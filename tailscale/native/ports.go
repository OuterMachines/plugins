package main

import (
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"sync"
	"time"
)

const maximumServedPorts = 64

type servedPort struct {
	Port   int  `json:"port"`
	TLS    bool `json:"tls"`
	Target int  `json:"target"`
}

type servedPortsRequest struct {
	Ports []servedPort `json:"ports"`
}

type servedPortAnswer struct {
	Port   int    `json:"port"`
	Served bool   `json:"served"`
	Reason string `json:"reason,omitempty"`
}

type servedPortsAnswer struct {
	Ports []servedPortAnswer `json:"ports"`
}

type servedListener struct {
	spec     servedPort
	listener net.Listener
	mu       sync.Mutex
	conns    map[net.Conn]struct{}
	closed   bool
}

func (r servedPortsRequest) validate() error {
	if len(r.Ports) > maximumServedPorts {
		return errors.New("at most 64 ports are served at once")
	}
	seen := make(map[int]struct{}, len(r.Ports))
	for _, port := range r.Ports {
		if port.Port < 1 || port.Port > 65535 || port.Port == 443 {
			return errors.New("a served port is between 1 and 65535 and is not 443")
		}
		if port.Target < 1 || port.Target > 65535 {
			return errors.New("a served port's target is a loopback port between 1 and 65535")
		}
		if _, duplicate := seen[port.Port]; duplicate {
			return errors.New("each served port is named once")
		}
		seen[port.Port] = struct{}{}
	}
	return nil
}

const taggedDeviceReason = "This computer's tailnet device is tagged, so it belongs to no one person and cannot tell your devices from anyone else's; a Task's port is served over Tailscale only on a device signed in as you."

func ownDevice(self identity, caller *inboundConn) bool {
	if !self.known || self.tagged {
		return false
	}
	who := caller.identity()
	return who != nil && who.Node != nil && !who.Node.IsTagged() && who.Node.Sharer == 0 && who.Node.User == self.user
}

const maxServedConns = 512

func (l *servedListener) track(conn net.Conn) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || len(l.conns) >= maxServedConns {
		return false
	}
	l.conns[conn] = struct{}{}
	return true
}

func (l *servedListener) forget(conn net.Conn) {
	l.mu.Lock()
	delete(l.conns, conn)
	l.mu.Unlock()
}

func (l *servedListener) close() {
	l.mu.Lock()
	l.closed = true
	conns := make([]net.Conn, 0, len(l.conns))
	for conn := range l.conns {
		conns = append(conns, conn)
	}
	l.mu.Unlock()
	_ = l.listener.Close()
	for _, conn := range conns {
		_ = conn.Close()
	}
}

func (s *session) acceptServed(served *servedListener) {
	for {
		conn, err := served.listener.Accept()
		if err != nil {
			return
		}
		go s.relayServed(served, conn)
	}
}

func halfClose(conn net.Conn) {
	switch closer := conn.(type) {
	case interface{ CloseWrite() error }:
		_ = closer.CloseWrite()
	default:
		_ = conn.Close()
	}
}

func (s *session) relayServed(served *servedListener, conn net.Conn) {
	if !served.track(conn) {
		_ = conn.Close()
		return
	}
	defer served.forget(conn)
	tracked := &inboundConn{Conn: conn, session: s}
	if address, err := netip.ParseAddrPort(conn.RemoteAddr().String()); err == nil {
		tracked.caller = address.Addr().Unmap()
	}
	s.mu.Lock()
	self := s.self
	s.mu.Unlock()
	if !ownDevice(self, tracked) {
		logger.Printf("refused a connection to served port %d from %s: not one of this person's own devices", served.spec.Port, tracked.caller)
		_ = conn.Close()
		return
	}
	var client net.Conn = tracked
	if served.spec.TLS {
		secured := tls.Server(tracked, &tls.Config{GetCertificate: s.certificate, NextProtos: []string{"http/1.1"}, MinVersion: tls.VersionTLS12})
		_ = secured.SetDeadline(time.Now().Add(15 * time.Second))
		if err := secured.Handshake(); err != nil {
			_ = secured.Close()
			return
		}
		_ = secured.SetDeadline(time.Time{})
		client = secured
	}
	upstream, err := net.DialTimeout("tcp", "127.0.0.1:"+strconv.Itoa(served.spec.Target), 5*time.Second)
	if err != nil {
		_ = client.Close()
		return
	}
	if !served.track(upstream) {
		_ = upstream.Close()
		_ = client.Close()
		return
	}
	defer served.forget(upstream)
	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(upstream, client)
		halfClose(upstream)
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(client, upstream)
		halfClose(client)
		done <- struct{}{}
	}()
	<-done
	<-done
	_ = client.Close()
	_ = upstream.Close()
}

func (s *session) servePorts(ports []servedPort) []servedPortAnswer {
	wanted := make(map[int]servedPort, len(ports))
	for _, port := range ports {
		wanted[port.Port] = port
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	tagged := s.self.tagged
	if s.served == nil {
		s.served = make(map[int]*servedListener)
	}
	if tagged {
		wanted = map[int]servedPort{}
	}
	stale := make([]*servedListener, 0)
	for port, served := range s.served {
		if spec, kept := wanted[port]; !kept || spec != served.spec {
			stale = append(stale, served)
			delete(s.served, port)
		}
	}
	s.mu.Unlock()
	for _, served := range stale {
		served.close()
	}
	answers := make([]servedPortAnswer, 0, len(ports))
	if tagged {
		for _, port := range ports {
			answers = append(answers, servedPortAnswer{Port: port.Port, Reason: taggedDeviceReason})
		}
		logger.Printf("served no Task ports on the tailnet: this device is tagged")
		return answers
	}
	for _, port := range ports {
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			answers = append(answers, servedPortAnswer{Port: port.Port, Reason: "this tailnet session is closing"})
			continue
		}
		_, open := s.served[port.Port]
		s.mu.Unlock()
		if open {
			answers = append(answers, servedPortAnswer{Port: port.Port, Served: true})
			continue
		}
		listener, err := s.server.Listen("tcp", ":"+strconv.Itoa(port.Port))
		if err != nil {
			answers = append(answers, servedPortAnswer{Port: port.Port, Reason: "the tailnet device could not listen on this port"})
			continue
		}
		served := &servedListener{spec: port, listener: listener, conns: make(map[net.Conn]struct{})}
		s.mu.Lock()
		if s.closed || s.served == nil {
			s.mu.Unlock()
			served.close()
			answers = append(answers, servedPortAnswer{Port: port.Port, Reason: "this tailnet session is closing"})
			continue
		}
		if _, exists := s.served[port.Port]; exists {
			s.mu.Unlock()
			served.close()
		} else {
			s.served[port.Port] = served
			s.mu.Unlock()
			go s.acceptServed(served)
		}
		answers = append(answers, servedPortAnswer{Port: port.Port, Served: true})
	}
	logger.Printf("serving %d Task ports on the tailnet", len(ports))
	return answers
}

func (s *session) closeServed() {
	s.mu.Lock()
	served := s.served
	s.served = nil
	s.mu.Unlock()
	for _, listener := range served {
		listener.close()
	}
}

func (h *helper) ports(w http.ResponseWriter, r *http.Request) {
	var request servedPortsRequest
	if err := decodeStrict(w, r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "the ports request is not valid JSON")
		return
	}
	if err := request.validate(); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	current, _ := h.current()
	if current == nil {
		writeError(w, http.StatusConflict, "the device is not started")
		return
	}
	writeJSON(w, http.StatusOK, servedPortsAnswer{Ports: current.servePorts(request.Ports)})
}
