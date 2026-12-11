package main

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
)

var (
	errNotPeer    = errors.New("target is not a device on this tailnet")
	errNotRunning = errors.New("this computer's tailnet device is not running")
)

func (s *session) serveProxy() {
	server := &http.Server{
		Handler:           http.HandlerFunc(s.proxyConnect),
		ReadHeaderTimeout: 10 * time.Second,
		ErrorLog:          log.New(io.Discard, "", 0),
	}
	_ = server.Serve(s.proxy)
}

func (s *session) proxyConnect(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodConnect {
		s.proxyRead(w, r)
		return
	}
	if !s.proxyAuthorized(r.Header.Get("Proxy-Authorization")) {
		w.Header().Add("Proxy-Authenticate", "Bearer")
		w.Header().Add("Proxy-Authenticate", `Basic realm="Outer"`)
		http.Error(w, "proxy authorization required", http.StatusProxyAuthRequired)
		return
	}
	host, portText, err := net.SplitHostPort(r.Host)
	port, portErr := strconv.ParseUint(portText, 10, 16)
	if err != nil || portErr != nil || port == 0 || strings.TrimSpace(host) == "" {
		http.Error(w, "target must be host:port", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	target, name, err := s.peerAddress(ctx, host)
	if errors.Is(err, errNotRunning) {
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	if err != nil {
		http.Error(w, errNotPeer.Error(), http.StatusForbidden)
		return
	}
	upstream, err := s.server.Sys().Dialer.Get().NetstackDialTCP(ctx, netip.AddrPortFrom(target, uint16(port)))
	if err != nil {
		http.Error(w, "the tailnet device could not connect", http.StatusBadGateway)
		return
	}
	s.noteDialed(name)
	defer upstream.Close()
	client, buffered, err := http.NewResponseController(w).Hijack()
	if err != nil {
		return
	}
	defer client.Close()
	if _, err := buffered.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		return
	}
	if buffered.Flush() != nil {
		return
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

func (s *session) proxyRead(w http.ResponseWriter, r *http.Request) {
	reads := r.Method == http.MethodGet || r.Method == http.MethodHead
	if !reads || !r.URL.IsAbs() || r.URL.Scheme != "http" {
		w.Header().Set("Allow", "CONNECT, GET, HEAD")
		http.Error(w, "only CONNECT, and GET or HEAD of an http address, are supported", http.StatusMethodNotAllowed)
		return
	}
	if !s.proxyAuthorized(r.Header.Get("Proxy-Authorization")) {
		w.Header().Add("Proxy-Authenticate", "Bearer")
		w.Header().Add("Proxy-Authenticate", `Basic realm="Outer"`)
		http.Error(w, "proxy authorization required", http.StatusProxyAuthRequired)
		return
	}
	portText := r.URL.Port()
	if portText == "" {
		portText = "80"
	}
	port, err := strconv.ParseUint(portText, 10, 16)
	targetHost := strings.TrimSpace(r.URL.Hostname())
	if err != nil || port == 0 || targetHost == "" {
		http.Error(w, "target must be host:port", http.StatusBadRequest)
		return
	}
	resolving, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	target, name, err := s.peerAddress(resolving, targetHost)
	cancel()
	if errors.Is(err, errNotRunning) {
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	if err != nil {
		http.Error(w, errNotPeer.Error(), http.StatusForbidden)
		return
	}
	transport := &http.Transport{
		DisableKeepAlives:     true,
		ResponseHeaderTimeout: 30 * time.Second,
		DialContext: func(ctx context.Context, _ string, _ string) (net.Conn, error) {
			dialing, cancel := context.WithTimeout(ctx, 15*time.Second)
			defer cancel()
			return s.server.Sys().Dialer.Get().NetstackDialTCP(dialing, netip.AddrPortFrom(target, uint16(port)))
		},
	}
	defer transport.CloseIdleConnections()
	outbound := r.Clone(r.Context())
	outbound.RequestURI = ""
	outbound.Body = http.NoBody
	outbound.ContentLength = 0
	for _, header := range []string{"Proxy-Authorization", "Proxy-Connection", "Connection", "Keep-Alive", "Te", "Trailer", "Transfer-Encoding", "Upgrade"} {
		outbound.Header.Del(header)
	}
	response, err := transport.RoundTrip(outbound)
	if err != nil {
		http.Error(w, "the tailnet device could not connect", http.StatusBadGateway)
		return
	}
	defer response.Body.Close()
	s.noteDialed(name)
	for header, values := range response.Header {
		if header == "Connection" || header == "Keep-Alive" || header == "Transfer-Encoding" {
			continue
		}
		for _, value := range values {
			w.Header().Add(header, value)
		}
	}
	w.WriteHeader(response.StatusCode)
	_, _ = io.Copy(w, response.Body)
}

func (s *session) proxyAuthorized(presented string) bool {
	if subtle.ConstantTimeCompare([]byte(presented), []byte("Bearer "+s.proxyToken)) == 1 {
		return true
	}
	scheme, encoded, found := strings.Cut(presented, " ")
	if !found || !strings.EqualFold(scheme, "Basic") {
		return false
	}
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(encoded))
	if err != nil {
		return false
	}
	_, password, found := strings.Cut(string(decoded), ":")
	return found && subtle.ConstantTimeCompare([]byte(password), []byte(s.proxyToken)) == 1
}

func (s *session) peerAddress(ctx context.Context, host string) (netip.Addr, string, error) {
	name := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
	if name == "" {
		return netip.Addr{}, "", errNotPeer
	}
	literal, literalErr := netip.ParseAddr(name)
	deadline := time.Now().Add(5 * time.Second)
	running := false
	for {
		status, err := s.client.Status(ctx)
		if err == nil && status.BackendState == ipn.Running.String() {
			running = true
			for _, peer := range status.Peer {
				if address, ok := matchPeer(peer, name, literal.Unmap(), literalErr == nil); ok {
					return address, strings.TrimSuffix(peer.DNSName, "."), nil
				}
			}
		}
		if time.Now().After(deadline) {
			if !running {
				return netip.Addr{}, "", errNotRunning
			}
			return netip.Addr{}, "", errNotPeer
		}
		select {
		case <-ctx.Done():
			return netip.Addr{}, "", ctx.Err()
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func matchPeer(peer *ipnstate.PeerStatus, name string, literal netip.Addr, isLiteral bool) (netip.Addr, bool) {
	if isLiteral {
		return literal, slices.Contains(peer.TailscaleIPs, literal)
	}
	peerName := strings.TrimSuffix(peer.DNSName, ".")
	if name == "" || peerName == "" || !strings.EqualFold(peerName, name) {
		return netip.Addr{}, false
	}
	for _, address := range peer.TailscaleIPs {
		if address.Is4() {
			return address, true
		}
	}
	if len(peer.TailscaleIPs) > 0 {
		return peer.TailscaleIPs[0], true
	}
	return netip.Addr{}, false
}
