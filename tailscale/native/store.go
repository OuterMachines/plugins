package main

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/types/key"
)

const acmeAccountKey = "acme-account.key.pem"

type stateStore struct {
	mu         sync.Mutex
	values     map[ipn.StateKey][]byte
	generation uint64
}

func decodeState(encoded string) (map[ipn.StateKey][]byte, error) {
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, err
	}
	values := map[ipn.StateKey][]byte{}
	if err := json.Unmarshal(raw, &values); err != nil {
		return nil, err
	}
	for key := range values {
		if key == "" || (isCertificateKey(string(key)) && !safeCertificateKey(string(key))) {
			return nil, errors.New("state holds an invalid key")
		}
	}
	return values, nil
}

func newStateStore(values map[ipn.StateKey][]byte, generation uint64) *stateStore {
	if values == nil {
		values = map[ipn.StateKey][]byte{}
	}
	return &stateStore{values: values, generation: generation}
}

func (s *stateStore) String() string { return "outer-tailnet memory store" }

func (s *stateStore) ReadState(id ipn.StateKey) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	value, ok := s.values[id]
	if !ok {
		return nil, ipn.ErrStateNotExist
	}
	return bytes.Clone(value), nil
}

func (s *stateStore) WriteState(id ipn.StateKey, value []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	previous, ok := s.values[id]
	if value == nil {
		if !ok {
			return nil
		}
		delete(s.values, id)
	} else {
		if ok && bytes.Equal(previous, value) {
			return nil
		}
		s.values[id] = bytes.Clone(value)
	}
	s.generation++
	return nil
}

func (s *stateStore) currentGeneration() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.generation
}

func (s *stateStore) export() (uint64, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := json.Marshal(s.values)
	if err != nil {
		return 0, "", err
	}
	return s.generation, base64.StdEncoding.EncodeToString(raw), nil
}

func isKeptKey(key ipn.StateKey) bool {
	return key == ipn.MachineKeyStateKey || isCertificateKey(string(key))
}

func (s *stateStore) kept() *string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.values[ipn.MachineKeyStateKey]; !ok {
		return nil
	}
	held := map[ipn.StateKey][]byte{}
	for key, value := range s.values {
		if isKeptKey(key) {
			held[key] = value
		}
	}
	raw, err := json.Marshal(held)
	if err != nil {
		return nil
	}
	encoded := base64.StdEncoding.EncodeToString(raw)
	return &encoded
}

func (s *stateStore) keepMachineAndCertificates() {
	s.mu.Lock()
	defer s.mu.Unlock()
	removed := false
	for key := range s.values {
		if !isKeptKey(key) {
			delete(s.values, key)
			removed = true
		}
	}
	if removed {
		s.generation++
	}
}

func validMachineKey(text string) bool {
	var machine key.MachinePrivate
	return machine.UnmarshalText([]byte(text)) == nil && !machine.IsZero()
}

func seedKept(values map[ipn.StateKey][]byte, kept *string, hostname string, now time.Time) map[ipn.StateKey][]byte {
	if kept == nil {
		return values
	}
	held, err := decodeState(*kept)
	if err != nil {
		return values
	}
	if values == nil {
		values = map[ipn.StateKey][]byte{}
	}
	adopt := func(key ipn.StateKey, value []byte) {
		if _, present := values[key]; !present {
			values[key] = value
		}
	}
	if machine, ok := held[ipn.MachineKeyStateKey]; ok && validMachineKey(string(machine)) {
		adopt(ipn.MachineKeyStateKey, machine)
	}
	if account, ok := held[acmeAccountKey]; ok {
		if block, _ := pem.Decode(account); block != nil {
			adopt(acmeAccountKey, account)
		}
	}
	for key, certificate := range held {
		domain, isCertificate := strings.CutSuffix(string(key), ".crt")
		if !isCertificate || !strings.HasPrefix(domain, hostname+".") {
			continue
		}
		privateKey, ok := held[ipn.StateKey(domain+".key")]
		if !ok || !currentPair(domain, certificate, privateKey, now) {
			continue
		}
		adopt(key, certificate)
		adopt(ipn.StateKey(domain+".key"), privateKey)
	}
	return values
}

func currentPair(domain string, certificate, privateKey []byte, now time.Time) bool {
	pair, err := tls.X509KeyPair(certificate, privateKey)
	if err != nil || len(pair.Certificate) == 0 {
		return false
	}
	leaf, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil {
		return false
	}
	return !now.Before(leaf.NotBefore) && now.Before(leaf.NotAfter) && leaf.VerifyHostname(domain) == nil
}

func isCertificateKey(key string) bool {
	return key == acmeAccountKey || strings.HasSuffix(key, ".crt") || strings.HasSuffix(key, ".key")
}

func safeCertificateKey(key string) bool {
	return key != "" && !strings.HasPrefix(key, ".") && !strings.Contains(key, "..") && !strings.ContainsAny(key, "/\\\x00")
}

func certificateFileName(key string) string {
	if rest, ok := strings.CutPrefix(key, "*."); ok {
		return "wildcard_." + rest
	}
	return key
}

func certificateStateKey(name string) string {
	if rest, ok := strings.CutPrefix(name, "wildcard_."); ok {
		return "*." + rest
	}
	return name
}

func (s *stateStore) writeCertificates(dir string) error {
	s.mu.Lock()
	files := map[string][]byte{}
	for key, value := range s.values {
		if isCertificateKey(string(key)) {
			files[certificateFileName(string(key))] = bytes.Clone(value)
		}
	}
	s.mu.Unlock()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	for name, value := range files {
		if err := os.WriteFile(filepath.Join(dir, name), value, 0o600); err != nil {
			return err
		}
	}
	return nil
}

func (s *stateStore) readCertificates(dir string) error {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	files := map[string][]byte{}
	for _, entry := range entries {
		key := certificateStateKey(entry.Name())
		if !entry.Type().IsRegular() || !isCertificateKey(key) || !safeCertificateKey(key) {
			continue
		}
		value, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			return err
		}
		files[key] = value
	}
	for key, value := range files {
		if key == acmeAccountKey {
			if err := s.WriteState(ipn.StateKey(key), value); err != nil {
				return err
			}
			continue
		}
		domain, isCertificate := strings.CutSuffix(key, ".crt")
		if !isCertificate {
			continue
		}
		privateKey, ok := files[domain+".key"]
		if !ok {
			continue
		}
		if _, err := tls.X509KeyPair(value, privateKey); err != nil {
			continue
		}
		if err := s.WriteState(ipn.StateKey(domain+".key"), privateKey); err != nil {
			return err
		}
		if err := s.WriteState(ipn.StateKey(key), value); err != nil {
			return err
		}
	}
	return nil
}
