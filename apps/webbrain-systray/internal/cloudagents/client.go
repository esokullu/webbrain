// Package cloudagents is the read-only Murshid OS directory client. The local
// account list never leaves Companion. Only the verified Cloud identity comes in.
package cloudagents

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
)

const (
	origin   = "https://webbrain.cloud"
	resource = origin + "/oauth/companion/agents"
	clientID = "webbrain-companion"
	scope    = "companion.agents"
)

var (
	ErrDenied      = errors.New("WebBrain Cloud authorization required")
	errUnavailable = errors.New("WebBrain Cloud unavailable")
	sessionID      = regexp.MustCompile(`^bs_[0-9a-f]{24}$`)
	profileID      = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
)

type Client struct {
	http *http.Client
	open func(string) error
}

func New(open func(string) error) *Client {
	return &Client{open: open, http: &http.Client{
		Timeout:       12 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

type Tokens struct {
	Access  string    `json:"access_token"`
	Refresh string    `json:"refresh_token"`
	Scope   string    `json:"scope"`
	Seconds int       `json:"expires_in"`
	Until   time.Time `json:"-"`
}

type Directory struct {
	Email    string    `json:"email"`
	Verified bool      `json:"email_verified"`
	Desktops []Desktop `json:"desktops"`
}

type Desktop struct {
	ID     string  `json:"id"`
	Name   string  `json:"name"`
	Status string  `json:"status"`
	Agents []Agent `json:"agents"`
}

type Agent struct {
	Kind    string `json:"kind"`
	ID      string `json:"id"`
	Name    string `json:"name"`
	Running *bool  `json:"running"`
}

func Dashboard(id string) string {
	if !sessionID.MatchString(id) {
		return ""
	}
	return origin + "/#browsers?session=" + id
}

func random() string {
	var b [32]byte
	rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}

// Authorize handles one state-bound callback on an ephemeral loopback port.
// Only the system browser sees the Cloud login and consent screens.
func (c *Client) Authorize(ctx context.Context) (Tokens, error) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return Tokens{}, errUnavailable
	}
	defer listener.Close()
	host := listener.Addr().String()
	callback := "http://" + host + "/oauth/callback"
	verifier, state := random(), random()
	challenge := sha256.Sum256([]byte(verifier))
	query := url.Values{
		"response_type": {"code"}, "client_id": {clientID}, "redirect_uri": {callback},
		"state": {state}, "scope": {scope}, "resource": {resource}, "code_challenge_method": {"S256"},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(challenge[:])},
	}
	codes := make(chan string, 1)
	server := &http.Server{ReadHeaderTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second, MaxHeaderBytes: 8192}
	server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		q := r.URL.Query()
		if r.Method != "GET" || r.Host != host || r.URL.Path != "/oauth/callback" ||
			q.Get("state") != state || q.Get("iss") != origin {
			http.NotFound(w, r)
			return
		}
		code := q.Get("code")
		if q.Has("error") {
			code = ""
		}
		io.WriteString(w, "Return to WebBrain Companion to check the connection. You can close this tab.")
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case codes <- code:
		default:
		}
	})
	go server.Serve(listener)
	defer server.Close()
	if c.open(origin+"/oauth/authorize?"+query.Encode()) != nil {
		return Tokens{}, errUnavailable
	}
	select {
	case code := <-codes:
		if code == "" {
			return Tokens{}, ErrDenied
		}
		return c.token(ctx, url.Values{"grant_type": {"authorization_code"}, "code": {code},
			"redirect_uri": {callback}, "code_verifier": {verifier}})
	case <-ctx.Done():
		return Tokens{}, ErrDenied
	}
}

func (c *Client) Refresh(ctx context.Context, refresh string) (Tokens, error) {
	return c.token(ctx, url.Values{"grant_type": {"refresh_token"}, "refresh_token": {refresh}})
}

func (c *Client) token(ctx context.Context, values url.Values) (Tokens, error) {
	values.Set("resource", resource)
	var t Tokens
	if err := c.request(ctx, origin+"/oauth/token", values, "", &t); err != nil {
		return Tokens{}, err
	}
	if t.Scope != scope || t.Seconds < 1 || t.Seconds > 86400 || t.Access == "" || t.Refresh == "" {
		return Tokens{}, ErrDenied
	}
	t.Until = time.Now().Add(time.Duration(t.Seconds) * time.Second)
	return t, nil
}

func (c *Client) Revoke(refresh string) {
	if refresh == "" {
		return
	}
	_ = c.request(context.Background(), origin+"/oauth/revoke", url.Values{"token": {refresh}}, "", nil)
}

func (c *Client) List(ctx context.Context, access string, identityOnly bool) (Directory, error) {
	endpoint := resource
	if identityOnly {
		endpoint += "?identity=1"
	}
	var result Directory
	if err := c.request(ctx, endpoint, nil, access, &result); err != nil {
		return Directory{}, err
	}
	result.Email = strings.TrimSpace(result.Email)
	if !result.Verified || result.Email == "" {
		return Directory{}, ErrDenied
	}
	if identityOnly {
		result.Desktops = nil
	}
	for _, d := range result.Desktops {
		if Dashboard(d.ID) == "" || !validName(d.Name) || (d.Status != "ready" && d.Status != "paused") {
			return Directory{}, errUnavailable
		}
		for _, a := range d.Agents {
			if (a.Kind != "hermes" && a.Kind != "pi") || !profileID.MatchString(a.ID) || !validName(a.Name) {
				return Directory{}, errUnavailable
			}
		}
	}
	return result, nil
}

func validName(s string) bool {
	return s != "" && len(s) <= 512 && strings.IndexFunc(s, func(r rune) bool {
		return unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
	}) < 0
}

func (c *Client) request(ctx context.Context, endpoint string, form url.Values, bearer string, out any) error {
	var body io.Reader
	method := http.MethodGet
	if form != nil {
		method = http.MethodPost
		form.Set("client_id", clientID)
		body = strings.NewReader(form.Encode())
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return errUnavailable
	}
	if form != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return errUnavailable
	}
	defer res.Body.Close()
	if res.StatusCode == 401 || res.StatusCode == 403 || res.StatusCode == 400 {
		return ErrDenied
	}
	if res.StatusCode != 200 {
		return errUnavailable
	}
	if out != nil && json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(out) != nil {
		return errUnavailable
	}
	return nil
}
