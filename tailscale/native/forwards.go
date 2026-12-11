package main

import (
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"sync"
	"time"
)

const (
	maximumForwards           = 16
	maximumForwardConnections = 256
	forwardDialTimeout        = 5 * time.Second
)

type forward struct {
	Host   string `json:"host"`
	Port   int    `json:"port"`
	Target int    `json:"target"`
}

type forwardsRequest struct {
	Forwards []forward `json:"forwards"`
}

type forwardAnswer struct {
	Host      string `json:"host"`
	Port      int    `json:"port"`
	Listening bool   `json:"listening"`
	Reason    string `json:"reason,omitempty"`
}

type forwardsAnswer struct {
	Forwards []forwardAnswer `json:"forwards"`
}

type forwardKey struct {
	host netip.Addr
	port int
}

type forwardListener struct {
	spec     forward
	listener net.Listener
	mu       sync.Mutex
	conns    map[net.Conn]struct{}
	closed   bool
}

func (r forwardsRequest) validate() error {
	if len(r.Forwards) > maximumForwards {
		return errors.New("at most 16 addresses are forwarded at once")
	}
	seen := make(map[forwardKey]struct{}, len(r.Forwards))
	for _, each := range r.Forwards {
		host, err := netip.ParseAddr(each.Host)
		if err != nil || host.Zone() != "" {
			return errors.New("a forwarded host is an IP address")
		}
		if each.Port < 1 || each.Port > 65535 || each.Port == 443 {
			return errors.New("a forwarded port is between 1 and 65535 and is not 443")
		}
		if each.Target < 1 || each.Target > 65535 {
			return errors.New("a forwarded port's target is a loopback port between 1 and 65535")
		}
		key := forwardKey{host: host.Unmap(), port: each.Port}
		if _, duplicate := seen[key]; duplicate {
			return errors.New("each forwarded host and port is named once")
		}
		seen[key] = struct{}{}
	}
	return nil
}

func (l *forwardListener) track(conn net.Conn) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || len(l.conns) >= maximumForwardConnections {
		return false
	}
	l.conns[conn] = struct{}{}
	return true
}

func (l *forwardListener) forget(conn net.Conn) {
	l.mu.Lock()
	delete(l.conns, conn)
	l.mu.Unlock()
}

func (l *forwardListener) close() {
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

func (l *forwardListener) accept() {
	for {
		conn, err := l.listener.Accept()
		if err != nil {
			return
		}
		go l.carry(conn)
	}
}

func (l *forwardListener) carry(client net.Conn) {
	if !l.track(client) {
		_ = client.Close()
		return
	}
	defer l.forget(client)
	upstream, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(l.spec.Target)), forwardDialTimeout)
	if err != nil {
		_ = client.Close()
		return
	}
	if !l.track(upstream) {
		_ = upstream.Close()
		_ = client.Close()
		return
	}
	defer l.forget(upstream)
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

func (s *session) deviceAddresses() map[netip.Addr]struct{} {
	held := make(map[netip.Addr]struct{}, 2)
	ip4, ip6 := s.server.TailscaleIPs()
	for _, address := range []netip.Addr{ip4, ip6} {
		if address.IsValid() {
			held[address] = struct{}{}
		}
	}
	return held
}

func (s *session) setForwards(forwards []forward) []forwardAnswer {
	wanted := make(map[forwardKey]forward, len(forwards))
	for _, each := range forwards {
		host, _ := netip.ParseAddr(each.Host)
		wanted[forwardKey{host: host.Unmap(), port: each.Port}] = each
	}
	held := s.deviceAddresses()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	if s.forwards == nil {
		s.forwards = make(map[forwardKey]*forwardListener)
	}
	stale := make([]*forwardListener, 0)
	for key, listener := range s.forwards {
		spec, kept := wanted[key]
		_, own := held[key.host]
		if !kept || !own || spec.Target != listener.spec.Target {
			stale = append(stale, listener)
			delete(s.forwards, key)
		}
	}
	s.mu.Unlock()
	for _, listener := range stale {
		listener.close()
	}
	answers := make([]forwardAnswer, 0, len(forwards))
	for _, each := range forwards {
		host, _ := netip.ParseAddr(each.Host)
		key := forwardKey{host: host.Unmap(), port: each.Port}
		answer := forwardAnswer{Host: each.Host, Port: each.Port}
		if _, own := held[key.host]; !own {
			answer.Reason = "This computer's tailnet device does not hold " + each.Host + " now."
			answers = append(answers, answer)
			continue
		}
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			answer.Reason = "This tailnet session is closing."
			answers = append(answers, answer)
			continue
		}
		_, open := s.forwards[key]
		s.mu.Unlock()
		if !open {
			listener, err := s.server.Listen("tcp", net.JoinHostPort(key.host.String(), strconv.Itoa(each.Port)))
			if err != nil {
				answer.Reason = "This computer's tailnet device could not listen on port " + strconv.Itoa(each.Port) + ": " + err.Error()
				answers = append(answers, answer)
				continue
			}
			opened := &forwardListener{spec: each, listener: listener, conns: make(map[net.Conn]struct{})}
			s.mu.Lock()
			if s.closed || s.forwards == nil {
				s.mu.Unlock()
				opened.close()
				answer.Reason = "This tailnet session is closing."
				answers = append(answers, answer)
				continue
			}
			if _, exists := s.forwards[key]; exists {
				s.mu.Unlock()
				opened.close()
			} else {
				s.forwards[key] = opened
				s.mu.Unlock()
				go opened.accept()
			}
		}
		answer.Listening = true
		answers = append(answers, answer)
	}
	s.mu.Lock()
	forwardCount := len(s.forwards)
	s.mu.Unlock()
	logger.Printf("forwarding %d addresses on the tailnet to this computer's loopback", forwardCount)
	return answers
}

func (s *session) closeForwards() {
	s.mu.Lock()
	forwards := s.forwards
	s.forwards = nil
	s.mu.Unlock()
	for _, listener := range forwards {
		listener.close()
	}
}

func (h *helper) forwards(w http.ResponseWriter, r *http.Request) {
	var request forwardsRequest
	if err := decodeStrict(w, r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "the forwards request is not valid JSON")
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
	writeJSON(w, http.StatusOK, forwardsAnswer{Forwards: current.setForwards(request.Forwards)})
}
