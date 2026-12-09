package main

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/tailscale/apitype"
)

const refusal = "This computer's Outer does not accept connections from this device.\n"

type inboundKey struct{}

type inboundConn struct {
	net.Conn
	session  *session
	caller   netip.Addr
	resolved sync.Once
	who      *apitype.WhoIsResponse
	closed   sync.Once
}

type inboundListener struct {
	net.Listener
	session *session
}

func (l *inboundListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	tracked := &inboundConn{Conn: conn, session: l.session}
	if address, err := netip.ParseAddrPort(conn.RemoteAddr().String()); err == nil {
		tracked.caller = address.Addr().Unmap()
	}
	l.session.mu.Lock()
	l.session.conns[tracked] = struct{}{}
	l.session.mu.Unlock()
	return tracked, nil
}

func (c *inboundConn) Close() error {
	c.closed.Do(func() {
		c.session.mu.Lock()
		delete(c.session.conns, c)
		c.session.mu.Unlock()
	})
	return c.Conn.Close()
}

func (c *inboundConn) identity() *apitype.WhoIsResponse {
	c.resolved.Do(func() {
		if !c.caller.IsValid() {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		who, err := c.session.client.WhoIs(ctx, c.Conn.RemoteAddr().String())
		if err != nil || who.Node == nil {
			logger.Printf("connection from %s: the tailnet does not know this caller", c.caller)
			return
		}
		c.who = who
		c.session.mu.Lock()
		self := c.session.self
		c.session.mu.Unlock()
		logger.Printf("connection from %s: device %s, tagged %v, same owner %v", c.caller, who.Node.ComputedName, who.Node.IsTagged(), !who.Node.IsTagged() && who.Node.User == self.user)
	})
	return c.who
}

func admits(mode string, self identity, caller *apitype.WhoIsResponse) bool {
	if caller == nil || caller.Node == nil {
		return false
	}
	if mode == admitTailnet || self.tagged {
		return true
	}
	return self.known && !caller.Node.IsTagged() && caller.Node.Sharer == 0 && caller.Node.User == self.user
}

func inboundContext(ctx context.Context, conn net.Conn) context.Context {
	if secured, ok := conn.(*tls.Conn); ok {
		if tracked, ok := secured.NetConn().(*inboundConn); ok {
			return context.WithValue(ctx, inboundKey{}, tracked)
		}
	}
	return ctx
}

func callerOf(request *http.Request) *inboundConn {
	conn, _ := request.Context().Value(inboundKey{}).(*inboundConn)
	return conn
}

func (s *session) servedName(requested string) (string, bool) {
	s.mu.Lock()
	domains := s.certDomains
	s.mu.Unlock()
	if len(domains) == 0 {
		return "", false
	}
	name := strings.TrimSuffix(strings.ToLower(requested), ".")
	if name == "" {
		return domains[0], true
	}
	for _, domain := range domains {
		if strings.EqualFold(domain, name) || (!strings.Contains(name, ".") && strings.HasPrefix(strings.ToLower(domain), name+".")) {
			return domain, true
		}
	}
	return "", false
}

func (s *session) certificate(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
	domain, ok := s.servedName(hello.ServerName)
	if !ok {
		return nil, errors.New("no certificate for this server name")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	certPEM, keyPEM, err := s.client.CertPair(ctx, domain)
	if err != nil {
		return nil, err
	}
	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return nil, err
	}
	return &pair, nil
}

func (s *session) listen(ctx context.Context) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	listener, err := s.server.Listen("tcp", ":443")
	if err != nil {
		return err
	}
	secured := tls.NewListener(&inboundListener{Listener: listener, session: s}, &tls.Config{
		GetCertificate: s.certificate,
		NextProtos:     []string{"http/1.1"},
		MinVersion:     tls.VersionTLS12,
	})
	server := &http.Server{
		Handler:           http.HandlerFunc(s.serveInbound),
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       2 * time.Minute,
		ConnContext:       inboundContext,
		ErrorLog:          log.New(io.Discard, "", 0),
	}
	s.mu.Lock()
	if ctx.Err() != nil {
		s.mu.Unlock()
		_ = listener.Close()
		return ctx.Err()
	}
	s.inbound = server
	s.mu.Unlock()
	go func() {
		_ = server.Serve(secured)
	}()
	return nil
}

func (s *session) serveInbound(w http.ResponseWriter, r *http.Request) {
	conn := callerOf(r)
	s.mu.Lock()
	mode := s.admit
	self := s.self
	s.mu.Unlock()
	if conn == nil || !admits(mode, self, conn.identity()) {
		logger.Printf("refused a request under %s", mode)
		w.Header().Set("Connection", "close")
		http.Error(w, refusal, http.StatusForbidden)
		return
	}
	s.forward.ServeHTTP(w, r)
}

func newForwarder(front frontTarget) *httputil.ReverseProxy {
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var dialer net.Dialer
			return dialer.DialContext(ctx, "unix", front.Socket)
		},
		MaxIdleConnsPerHost: 32,
		IdleConnTimeout:     90 * time.Second,
		DisableCompression:  true,
	}
	return &httputil.ReverseProxy{
		Rewrite: func(request *httputil.ProxyRequest) {
			request.Out.URL.Scheme = "http"
			request.Out.URL.Host = request.In.Host
			request.Out.Host = request.In.Host
			for name := range request.Out.Header {
				if strings.HasPrefix(strings.ToLower(name), "outer-front-") {
					delete(request.Out.Header, name)
				}
			}
			request.Out.Header.Del("Forwarded")
			request.Out.Header.Del("X-Real-Ip")
			caller := ""
			if conn := callerOf(request.In); conn != nil {
				caller = conn.caller.String()
			}
			request.Out.Header.Set("Outer-Front-Token", front.Token)
			request.Out.Header.Set("Outer-Front-Caller", caller)
			request.Out.Header.Set("Outer-Front-Scheme", "https")
		},
		Transport:     transport,
		FlushInterval: -1,
		ErrorLog:      log.New(io.Discard, "", 0),
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			w.WriteHeader(http.StatusBadGateway)
		},
	}
}
