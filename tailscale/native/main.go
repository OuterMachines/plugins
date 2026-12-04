package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"tailscale.com/ipn"
)

const protocolVersion = "outer-tailnet.v1"

var logger = log.New(os.Stderr, "outer-tailnet: ", log.LstdFlags|log.LUTC)

var ambientTailscaleSecrets = []string{"TS_AUTHKEY", "TS_AUTH_KEY", "TS_CLIENT_SECRET", "TS_CLIENT_ID", "TS_ID_TOKEN", "TS_AUDIENCE"}

type helper struct {
	base    string
	mu      sync.Mutex
	session *session
	store   *stateStore
}

type stateAnswer struct {
	Generation uint64  `json:"generation"`
	State      string  `json:"state"`
	Kept       *string `json:"kept"`
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func decodeStrict(w http.ResponseWriter, r *http.Request, target any) error {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	decoder.DisallowUnknownFields()
	return decoder.Decode(target)
}

func (h *helper) current() (*session, *stateStore) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.session, h.store
}

func (h *helper) start(w http.ResponseWriter, r *http.Request) {
	var request startRequest
	if err := decodeStrict(w, r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "the start request is not valid JSON")
		return
	}
	if err := request.validate(); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	var seed map[ipn.StateKey][]byte
	if request.State != nil {
		decoded, err := decodeState(*request.State)
		if err != nil {
			writeError(w, http.StatusBadRequest, "state is not a base64 tsnet state document")
			return
		}
		seed = decoded
	}
	seed = seedKept(seed, request.Kept, request.Hostname, time.Now())
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.session != nil {
		writeError(w, http.StatusConflict, "the device is already started")
		return
	}
	generation := uint64(0)
	if h.store != nil {
		generation = h.store.currentGeneration()
	}
	store := newStateStore(seed, generation)
	opened, err := openSession(h.base, request, store)
	if err != nil {
		logger.Printf("starting the device: %v", err)
		writeError(w, http.StatusBadGateway, "the tailnet device could not start")
		return
	}
	h.session = opened
	h.store = store
	logger.Printf("device %s started", request.Hostname)
	w.WriteHeader(http.StatusNoContent)
}

func (h *helper) status(w http.ResponseWriter, r *http.Request) {
	current, store := h.current()
	if current == nil {
		generation := uint64(0)
		if store != nil {
			generation = store.currentGeneration()
		}
		writeJSON(w, http.StatusOK, idleStatus(generation))
		return
	}
	answer, err := current.describe(r.Context())
	if err != nil {
		writeError(w, http.StatusBadGateway, "the tailnet device did not answer")
		return
	}
	writeJSON(w, http.StatusOK, answer)
}

func (h *helper) state(w http.ResponseWriter, _ *http.Request) {
	current, store := h.current()
	if store == nil {
		writeError(w, http.StatusConflict, "the device was never started")
		return
	}
	if current != nil {
		current.syncCertificates()
	}
	generation, encoded, err := store.export()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "the state could not be exported")
		return
	}
	writeJSON(w, http.StatusOK, stateAnswer{Generation: generation, State: encoded, Kept: store.kept()})
}

func (h *helper) settings(w http.ResponseWriter, r *http.Request) {
	var request settingsRequest
	if err := decodeStrict(w, r, &request); err != nil || !validAdmit(request.Admit) {
		writeError(w, http.StatusBadRequest, "admit must be same-user or tailnet")
		return
	}
	current, _ := h.current()
	if current == nil {
		writeError(w, http.StatusConflict, "the device is not started")
		return
	}
	current.setAdmit(request.Admit)
	w.WriteHeader(http.StatusNoContent)
}

func (h *helper) logout(w http.ResponseWriter, r *http.Request) {
	current, store := h.current()
	if current == nil {
		writeError(w, http.StatusConflict, "the device is not started")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	if err := current.client.Logout(ctx); err != nil {
		logger.Printf("signing out: %v", err)
		writeError(w, http.StatusBadGateway, "Tailscale did not accept the sign-out")
		return
	}
	h.mu.Lock()
	if h.session == current {
		h.session = nil
	}
	h.mu.Unlock()
	current.close()
	store.keepMachineAndCertificates()
	logger.Print("device signed out")
	generation, encoded, err := store.export()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "the state could not be exported")
		return
	}
	writeJSON(w, http.StatusOK, stateAnswer{Generation: generation, State: encoded, Kept: store.kept()})
}

func (h *helper) close() {
	h.mu.Lock()
	current := h.session
	h.session = nil
	h.mu.Unlock()
	if current != nil {
		current.close()
	}
}

func listenControl(path string) (net.Listener, error) {
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return nil, errors.New("the control path exists and is not a socket")
		}
		if conn, err := net.DialTimeout("unix", path, time.Second); err == nil {
			_ = conn.Close()
			return nil, errors.New("another helper holds the control socket")
		}
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	}
	previous := syscall.Umask(0o177)
	listener, err := net.Listen("unix", path)
	syscall.Umask(previous)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		_ = listener.Close()
		return nil, err
	}
	return listener, nil
}

func watchController(ctx context.Context, parent int, stop context.CancelFunc) {
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if os.Getppid() != parent {
				logger.Print("the controller exited; stopping")
				stop()
				return
			}
		}
	}
}

func run() error {
	socket := flag.String("socket", "", "control socket path")
	flag.Parse()
	if *socket == "" || flag.NArg() != 0 || !filepath.IsAbs(*socket) {
		return errors.New("usage: outer-tailnet --socket <absolute path>")
	}
	parent := os.Getppid()
	for _, name := range ambientTailscaleSecrets {
		if err := os.Unsetenv(name); err != nil {
			return err
		}
	}
	if err := os.Setenv("TS_NO_LOGS_NO_SUPPORT", "true"); err != nil {
		return err
	}
	listener, err := listenControl(*socket)
	if err != nil {
		return err
	}
	h := &helper{base: filepath.Dir(*socket)}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/start", h.start)
	mux.HandleFunc("GET /v1/status", h.status)
	mux.HandleFunc("GET /v1/state", h.state)
	mux.HandleFunc("POST /v1/settings", h.settings)
	mux.HandleFunc("POST /v1/logout", h.logout)
	mux.HandleFunc("POST /v1/ports", h.ports)
	mux.HandleFunc("POST /v1/forwards", h.forwards)
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 32768, ErrorLog: log.New(io.Discard, "", 0)}
	signals, release := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	defer release()
	ctx, cancel := context.WithCancel(signals)
	defer cancel()
	go watchController(ctx, parent, cancel)
	go func() {
		<-ctx.Done()
		_ = server.Close()
	}()
	logger.Printf("control socket ready, controller pid %d", parent)
	err = server.Serve(listener)
	h.close()
	_ = os.Remove(*socket)
	logger.Print("stopped")
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func main() {
	if err := run(); err != nil {
		logger.Print(err)
		os.Exit(1)
	}
}
