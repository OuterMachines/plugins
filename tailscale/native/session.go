package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
)

const (
	admitSameUser = "same-user"
	admitTailnet  = "tailnet"
)

var hostnamePattern = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

type frontTarget struct {
	Socket string `json:"socket"`
	Token  string `json:"token"`
}

type startRequest struct {
	Hostname   string       `json:"hostname"`
	State      *string      `json:"state"`
	AuthKey    *string      `json:"authKey"`
	Kept       *string      `json:"kept"`
	Admit      string       `json:"admit"`
	Front      *frontTarget `json:"front"`
	ProxyToken string       `json:"proxyToken"`
}

type settingsRequest struct {
	Admit string `json:"admit"`
}

type statusAnswer struct {
	Protocol          string     `json:"protocol"`
	Backend           string     `json:"backend"`
	AuthURL           *string    `json:"authUrl"`
	DNSName           *string    `json:"dnsName"`
	Addresses         []string   `json:"addresses"`
	CertDomains       []string   `json:"certDomains"`
	MagicDNS          bool       `json:"magicDNS"`
	CertificateReady  bool       `json:"certificateReady"`
	CertificateExpiry *string    `json:"certificateExpiry"`
	CertificateError  *string    `json:"certificateError"`
	KeyExpiry         *string    `json:"keyExpiry"`
	Tagged            bool       `json:"tagged"`
	LoginName         *string    `json:"loginName"`
	Admit             *string    `json:"admit"`
	Serving           bool       `json:"serving"`
	StateGeneration   uint64     `json:"stateGeneration"`
	ProxyPort         *int       `json:"proxyPort"`
	Health            []string   `json:"health"`
	Peers             []peerPath `json:"peers"`
}

type peerPath struct {
	DNSName string `json:"dnsName"`
	Path    string `json:"path"`
}

const (
	pathDirect  = "direct"
	pathRelayed = "relayed"
)

type identity struct {
	user   tailcfg.UserID
	tagged bool
	known  bool
}

type session struct {
	server     *tsnet.Server
	client     *local.Client
	store      *stateStore
	dir        string
	front      *frontTarget
	forward    *httputil.ReverseProxy
	proxyToken string
	proxy      net.Listener
	proxyPort  int
	cancel     context.CancelFunc
	done       chan struct{}

	mu                sync.Mutex
	closed            bool
	admit             string
	self              identity
	certDomains       []string
	certificateReady  bool
	certificateExpiry time.Time
	certificateError  string
	fetching          bool
	retry             time.Duration
	nextCertificate   time.Time
	serving           bool
	inbound           *http.Server
	conns             map[*inboundConn]struct{}
	dialed            map[string]struct{}
	paths             map[string]string
	served            map[int]*servedListener
	forwards          map[forwardKey]*forwardListener
}

func validAdmit(mode string) bool {
	return mode == admitSameUser || mode == admitTailnet
}

func (r startRequest) validate() error {
	switch {
	case !hostnamePattern.MatchString(r.Hostname):
		return errors.New("hostname must be one lowercase DNS label")
	case !validAdmit(r.Admit):
		return errors.New("admit must be same-user or tailnet")
	case r.AuthKey != nil && !strings.HasPrefix(*r.AuthKey, "tskey-"):
		return errors.New("authKey is not a Tailscale key")
	case len(r.ProxyToken) < 16:
		return errors.New("proxyToken is too short")
	case r.Front != nil && !filepath.IsAbs(r.Front.Socket):
		return errors.New("front.socket must be an absolute path")
	case r.Front != nil && len(r.Front.Token) < 16:
		return errors.New("front.token is too short")
	}
	return nil
}

func idleStatus(generation uint64) statusAnswer {
	return statusAnswer{
		Protocol:        protocolVersion,
		Backend:         ipn.NoState.String(),
		Addresses:       []string{},
		CertDomains:     []string{},
		Health:          []string{},
		Peers:           []peerPath{},
		StateGeneration: generation,
	}
}

func optional(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

func openSession(base string, request startRequest, store *stateStore) (*session, error) {
	dir, err := os.MkdirTemp(base, "tsnet-")
	if err != nil {
		return nil, err
	}
	if err := store.writeCertificates(filepath.Join(dir, "certs")); err != nil {
		_ = os.RemoveAll(dir)
		return nil, err
	}
	authKey := ""
	if request.AuthKey != nil {
		authKey = *request.AuthKey
	}
	server := &tsnet.Server{Dir: dir, Store: store, Hostname: request.Hostname, AuthKey: authKey, UserLogf: quiet}
	client, err := server.LocalClient()
	if err != nil {
		_ = server.Close()
		_ = os.RemoveAll(dir)
		return nil, err
	}
	proxy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		_ = server.Close()
		_ = os.RemoveAll(dir)
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &session{
		server:     server,
		client:     client,
		store:      store,
		dir:        dir,
		front:      request.Front,
		proxyToken: request.ProxyToken,
		proxy:      proxy,
		proxyPort:  proxy.Addr().(*net.TCPAddr).Port,
		cancel:     cancel,
		done:       make(chan struct{}),
		admit:      request.Admit,
		retry:      time.Minute,
		conns:      map[*inboundConn]struct{}{},
		dialed:     map[string]struct{}{},
		paths:      map[string]string{},
	}
	if request.Front != nil {
		s.forward = newForwarder(*request.Front)
	}
	go s.serveProxy()
	go s.monitor(ctx)
	return s, nil
}

func quiet(string, ...any) {}

func (s *session) certificateDir() string {
	return filepath.Join(s.dir, "certs")
}

func (s *session) syncCertificates() {
	if err := s.store.readCertificates(s.certificateDir()); err != nil {
		logger.Printf("reading certificates: %v", err)
	}
}

func (s *session) monitor(ctx context.Context) {
	defer close(s.done)
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	loginAsked := time.Now()
	configured := false
	backend := ""
	health := ""
	for {
		status, err := s.client.StatusWithoutPeers(ctx)
		if err == nil {
			if status.BackendState != backend {
				backend = status.BackendState
				logger.Printf("device state %s", backend)
			}
			if said := strings.Join(status.Health, "; "); said != health {
				health = said
				if said == "" {
					logger.Print("health: no warnings")
				} else {
					logger.Printf("health: %s", said)
				}
			}
			s.observe(status)
			if backend == ipn.NeedsLogin.String() && status.AuthURL == "" && time.Since(loginAsked) > 15*time.Second {
				loginAsked = time.Now()
				if err := s.client.StartLoginInteractive(ctx); err != nil {
					logger.Printf("asking for a sign-in link: %v", err)
				}
			}
			if backend == ipn.Running.String() {
				if !configured {
					configured = s.client.SetServeConfig(ctx, new(ipn.ServeConfig)) == nil
				}
				if configured && s.front != nil {
					s.ensureServing(ctx, status)
				}
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (s *session) observe(status *ipnstate.Status) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.certDomains = slices.Clone(status.CertDomains)
	if status.Self != nil && status.BackendState == ipn.Running.String() {
		s.self = identity{
			user:   status.Self.UserID,
			tagged: status.Self.Tags != nil && status.Self.Tags.Len() > 0,
			known:  true,
		}
	}
}

func (s *session) ensureServing(ctx context.Context, status *ipnstate.Status) {
	if len(status.CertDomains) == 0 || status.CurrentTailnet == nil || !status.CurrentTailnet.MagicDNSEnabled {
		return
	}
	s.mu.Lock()
	if s.serving || s.fetching || time.Now().Before(s.nextCertificate) {
		s.mu.Unlock()
		return
	}
	s.fetching = true
	s.mu.Unlock()
	go s.prepareServing(ctx, status.CertDomains[0])
}

func (s *session) prepareServing(ctx context.Context, domain string) {
	expiry, err := s.fetchCertificate(ctx, domain)
	s.syncCertificates()
	if err != nil {
		s.mu.Lock()
		s.fetching = false
		s.certificateError = err.Error()
		s.nextCertificate = time.Now().Add(s.retry)
		s.retry = min(s.retry*2, time.Hour)
		s.mu.Unlock()
		logger.Printf("certificate for %s not ready: %v", domain, err)
		return
	}
	s.mu.Lock()
	s.certificateReady = true
	s.certificateExpiry = expiry
	s.certificateError = ""
	s.mu.Unlock()
	logger.Printf("certificate for %s ready, valid until %s", domain, expiry.UTC().Format(time.RFC3339))
	err = s.listen(ctx)
	s.mu.Lock()
	s.fetching = false
	s.serving = err == nil
	s.mu.Unlock()
	if err != nil {
		logger.Printf("serving https on %s: %v", domain, err)
		return
	}
	logger.Printf("serving https on %s", domain)
}

func (s *session) fetchCertificate(ctx context.Context, domain string) (time.Time, error) {
	fetchCtx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	certPEM, keyPEM, err := s.client.CertPair(fetchCtx, domain)
	if err != nil {
		return time.Time{}, err
	}
	if _, err := tls.X509KeyPair(certPEM, keyPEM); err != nil {
		return time.Time{}, err
	}
	block, _ := pem.Decode(certPEM)
	if block == nil {
		return time.Time{}, errors.New("certificate is not PEM")
	}
	leaf, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return time.Time{}, err
	}
	return leaf.NotAfter, nil
}

func (s *session) noteDialed(name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dialed[name] = struct{}{}
}

func pathOf(peer *ipnstate.PeerStatus) string {
	if peer.CurAddr != "" {
		return pathDirect
	}
	if peer.Relay != "" || peer.PeerRelay != "" {
		return pathRelayed
	}
	return ""
}

func (s *session) peerPaths(status *ipnstate.Status) []peerPath {
	found := map[string]string{}
	s.mu.Lock()
	for _, peer := range status.Peer {
		name := strings.TrimSuffix(peer.DNSName, ".")
		if _, ok := s.dialed[name]; !ok {
			continue
		}
		if path := pathOf(peer); path != "" {
			found[name] = path
		}
	}
	changed := []string{}
	for name, path := range found {
		if s.paths[name] != path {
			changed = append(changed, name)
		}
	}
	gone := []string{}
	for name := range s.paths {
		if _, ok := found[name]; !ok {
			gone = append(gone, name)
		}
	}
	s.paths = found
	s.mu.Unlock()
	slices.Sort(changed)
	slices.Sort(gone)
	for _, name := range changed {
		if found[name] == pathDirect {
			logger.Printf("path to %s is direct", name)
		} else {
			logger.Printf("path to %s goes through Tailscale's relay", name)
		}
	}
	for _, name := range gone {
		logger.Printf("no open path to %s", name)
	}
	paths := make([]peerPath, 0, len(found))
	for name, path := range found {
		paths = append(paths, peerPath{DNSName: name, Path: path})
	}
	slices.SortFunc(paths, func(left, right peerPath) int { return strings.Compare(left.DNSName, right.DNSName) })
	return paths
}

func (s *session) describe(ctx context.Context) (statusAnswer, error) {
	s.syncCertificates()
	status, err := s.client.Status(ctx)
	if err != nil {
		return statusAnswer{}, err
	}
	answer := idleStatus(s.store.currentGeneration())
	answer.Backend = status.BackendState
	answer.AuthURL = optional(status.AuthURL)
	for _, address := range status.TailscaleIPs {
		answer.Addresses = append(answer.Addresses, address.String())
	}
	answer.CertDomains = append(answer.CertDomains, status.CertDomains...)
	answer.MagicDNS = status.CurrentTailnet != nil && status.CurrentTailnet.MagicDNSEnabled
	answer.Health = append(answer.Health, status.Health...)
	answer.Peers = s.peerPaths(status)
	if self := status.Self; self != nil {
		answer.DNSName = optional(strings.TrimSuffix(self.DNSName, "."))
		answer.Tagged = self.Tags != nil && self.Tags.Len() > 0
		if self.KeyExpiry != nil {
			answer.KeyExpiry = optional(self.KeyExpiry.UTC().Format(time.RFC3339))
		}
		if profile, ok := status.User[self.UserID]; ok && !answer.Tagged {
			answer.LoginName = optional(profile.LoginName)
		}
	}
	port := s.proxyPort
	answer.ProxyPort = &port
	s.mu.Lock()
	answer.Admit = optional(s.admit)
	answer.CertificateReady = s.certificateReady
	answer.CertificateError = optional(s.certificateError)
	if !s.certificateExpiry.IsZero() {
		answer.CertificateExpiry = optional(s.certificateExpiry.UTC().Format(time.RFC3339))
	}
	answer.Serving = s.serving
	s.mu.Unlock()
	return answer, nil
}

func (s *session) setAdmit(mode string) {
	s.mu.Lock()
	s.admit = mode
	self := s.self
	conns := make([]*inboundConn, 0, len(s.conns))
	for conn := range s.conns {
		conns = append(conns, conn)
	}
	s.mu.Unlock()
	for _, conn := range conns {
		if !admits(mode, self, conn.identity()) {
			_ = conn.Close()
		}
	}
}

func (s *session) close() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.cancel()
	_ = s.proxy.Close()
	s.closeServed()
	s.closeForwards()
	s.mu.Lock()
	inbound := s.inbound
	conns := make([]*inboundConn, 0, len(s.conns))
	for conn := range s.conns {
		conns = append(conns, conn)
	}
	s.mu.Unlock()
	if inbound != nil {
		_ = inbound.Close()
	}
	for _, conn := range conns {
		_ = conn.Close()
	}
	<-s.done
	s.syncCertificates()
	_ = s.server.Close()
	_ = os.RemoveAll(s.dir)
}
