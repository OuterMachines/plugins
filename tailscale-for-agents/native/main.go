package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/tsnet"
)

type connector struct {
	mu     sync.Mutex
	server *tsnet.Server
	client *local.Client
	dir    string
}

func refuse(w http.ResponseWriter) {
	http.Error(w, "private connection refused", http.StatusBadGateway)
}

func quiet(string, ...any) {}

func (c *connector) close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.server == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = c.client.Logout(ctx)
	_ = c.server.Close()
	c.server = nil
	c.client = nil
}

func (c *connector) start(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var options ipn.Options
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 65536)).Decode(&options) != nil || options.UpdatePrefs == nil || !strings.HasPrefix(options.AuthKey, "tskey-auth-") {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	prefs := options.UpdatePrefs
	if !prefs.ShieldsUp || !prefs.WantRunning || len(prefs.AdvertiseTags) == 0 || len(prefs.AdvertiseRoutes) != 0 || prefs.ExitNodeID != "" || prefs.ExitNodeIP.IsValid() {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.server != nil {
		w.WriteHeader(http.StatusConflict)
		return
	}
	s := &tsnet.Server{Dir: c.dir, Store: new(mem.Store), Hostname: prefs.Hostname, Ephemeral: true, Logf: quiet, UserLogf: quiet}
	lc, err := s.LocalClient()
	if err != nil {
		_ = s.Close()
		refuse(w)
		return
	}
	if err = lc.Start(r.Context(), options); err != nil {
		_ = s.Close()
		refuse(w)
		return
	}
	c.server = s
	c.client = lc
	w.WriteHeader(http.StatusNoContent)
}

func (c *connector) status(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	c.mu.Lock()
	lc := c.client
	c.mu.Unlock()
	if lc == nil {
		_ = json.NewEncoder(w).Encode(ipnstate.Status{BackendState: "NeedsLogin"})
		return
	}
	status, err := lc.Status(r.Context())
	if err != nil {
		refuse(w)
		return
	}
	_ = json.NewEncoder(w).Encode(status)
}

type statusSummary struct {
	BackendState string
	TUN          bool
	Self         string
	Online       bool
	Expired      bool
	Tags         string
	ExitNode     bool
}

func summarize(status *ipnstate.Status) statusSummary {
	summary := statusSummary{BackendState: status.BackendState, TUN: status.TUN, ExitNode: status.ExitNodeStatus != nil}
	if status.Self != nil {
		summary.Self = string(status.Self.ID)
		summary.Online = status.Self.Online
		summary.Expired = status.Self.Expired
		if status.Self.Tags != nil {
			summary.Tags = strings.Join(status.Self.Tags.AsSlice(), ",")
		}
	}
	return summary
}

func (c *connector) watchStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		refuse(w)
		return
	}
	c.mu.Lock()
	lc := c.client
	c.mu.Unlock()
	w.Header().Set("Content-Type", "application/x-ndjson")
	encoder := json.NewEncoder(w)
	if lc == nil {
		_ = encoder.Encode(ipnstate.Status{BackendState: "NeedsLogin"})
		return
	}
	watcher, err := lc.WatchIPNBus(r.Context(), ipn.NotifyInitialState)
	if err != nil {
		refuse(w)
		return
	}
	defer watcher.Close()
	var sent *statusSummary
	for {
		if _, err := watcher.Next(); err != nil {
			return
		}
		status, err := lc.Status(r.Context())
		if err != nil {
			return
		}
		summary := summarize(status)
		if sent != nil && *sent == summary {
			continue
		}
		if encoder.Encode(status) != nil {
			return
		}
		flusher.Flush()
		sent = &summary
	}
}

func (c *connector) dns(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	c.mu.Lock()
	lc := c.client
	c.mu.Unlock()
	if lc == nil {
		refuse(w)
		return
	}
	bytes, _, err := lc.QueryDNS(r.Context(), r.URL.Query().Get("name"), r.URL.Query().Get("type"))
	if err != nil {
		refuse(w)
		return
	}
	_ = json.NewEncoder(w).Encode(struct{ Bytes []byte }{Bytes: bytes})
}

func serveDial(w http.ResponseWriter, r *http.Request, dial func(context.Context, netip.AddrPort) (net.Conn, error)) {
	if r.Method != http.MethodPost || !strings.Contains(strings.ToLower(r.Header.Get("Connection")), "upgrade") || r.Header.Get("Upgrade") != "ts-dial" || r.Header.Get("Dial-Network") != "tcp" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	ip, err := netip.ParseAddr(r.Header.Get("Dial-Host"))
	port, portErr := strconv.ParseUint(r.Header.Get("Dial-Port"), 10, 16)
	if err != nil || portErr != nil || port == 0 || ip.Zone() != "" || ip.Is4In6() {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	ip = ip.Unmap()
	if ip.IsLoopback() || ip.IsUnspecified() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	upstream, err := dial(ctx, netip.AddrPortFrom(ip, uint16(port)))
	if err != nil {
		refuse(w)
		return
	}
	defer upstream.Close()
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		refuse(w)
		return
	}
	w.Header().Set("Connection", "upgrade")
	w.Header().Set("Upgrade", "ts-dial")
	w.WriteHeader(http.StatusSwitchingProtocols)
	client, buffered, err := hijacker.Hijack()
	if err != nil {
		return
	}
	defer client.Close()
	if buffered.Flush() != nil {
		return
	}
	halfClose := func(conn net.Conn) {
		if closer, ok := conn.(interface{ CloseWrite() error }); ok {
			_ = closer.CloseWrite()
		} else {
			_ = conn.Close()
		}
	}
	finished := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(upstream, buffered)
		halfClose(upstream)
		finished <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(client, upstream)
		halfClose(client)
		finished <- struct{}{}
	}()
	<-finished
	<-finished
}

func (c *connector) dial(w http.ResponseWriter, r *http.Request) {
	c.mu.Lock()
	s := c.server
	c.mu.Unlock()
	if s == nil {
		refuse(w)
		return
	}
	serveDial(w, r, s.Sys().Dialer.Get().NetstackDialTCP)
}

func run() error {
	socket := flag.String("socket", "", "")
	dir := flag.String("state-dir", "", "")
	flag.Parse()
	if *socket == "" || *dir == "" {
		return errors.New("connector paths required")
	}
	if err := os.Setenv("TS_NO_LOGS_NO_SUPPORT", "true"); err != nil {
		return err
	}
	parent := os.Getppid()
	previousUmask := syscall.Umask(0o177)
	listener, err := net.Listen("unix", *socket)
	syscall.Umask(previousUmask)
	if err != nil {
		return err
	}
	defer func() {
		_ = listener.Close()
		_ = os.Remove(*socket)
	}()
	if err := os.Chmod(*socket, 0600); err != nil {
		return err
	}
	c := &connector{dir: *dir}
	defer c.close()
	mux := http.NewServeMux()
	mux.HandleFunc("/localapi/v0/start", c.start)
	mux.HandleFunc("/localapi/v0/status", c.status)
	mux.HandleFunc("/localapi/v0/dns-query", c.dns)
	mux.HandleFunc("/private-network/v1/watch-status", c.watchStatus)
	mux.HandleFunc("/localapi/v0/dial", c.dial)
	mux.HandleFunc("/localapi/v0/logout", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		c.close()
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("/private-network/v1/capabilities", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"protocol": "outer-tailnet-connector.v1", "privateDial": true, "statusWatch": true})
	})
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 32768}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	go func() {
		ticker := time.NewTicker(250 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if os.Getppid() != parent {
					stop()
					return
				}
			}
		}
	}()
	go func() {
		<-ctx.Done()
		c.close()
		_ = server.Close()
	}()
	err = server.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func main() {
	if run() != nil {
		os.Exit(1)
	}
}
