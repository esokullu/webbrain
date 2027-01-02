package cloudagents

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func response(code int, s string) *http.Response {
	return &http.Response{StatusCode: code, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(s))}
}

func TestConsentCallbackAndReadOnlyDirectory(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var auth url.Values
	client := New(func(link string) error {
		u, err := url.Parse(link)
		if err != nil || u.Scheme+"://"+u.Host+u.Path != origin+"/oauth/authorize" {
			t.Fatal("bad authorization endpoint")
		}
		auth = u.Query()
		if auth.Get("scope") != scope || auth.Get("client_id") != clientID || auth.Get("resource") != resource ||
			auth.Get("code_challenge_method") != "S256" || len(auth.Get("state")) < 40 {
			t.Fatal(auth)
		}
		redirect := auth.Get("redirect_uri")
		if !strings.HasPrefix(redirect, "http://127.0.0.1:") || !strings.HasSuffix(redirect, "/oauth/callback") {
			t.Fatal(redirect)
		}
		for _, tc := range []struct {
			issuer, state string
			want          int
		}{
			{origin, "fake", 404}, {"https://other.invalid", auth.Get("state"), 404}, {origin, auth.Get("state"), 200},
		} {
			q := url.Values{"iss": {tc.issuer}, "state": {tc.state}, "code": {"private-code"}}
			res, err := http.Get(redirect + "?" + q.Encode())
			if err != nil {
				t.Fatal(err)
			}
			b, _ := io.ReadAll(res.Body)
			res.Body.Close()
			if res.StatusCode != tc.want || strings.Contains(string(b), "private-code") {
				t.Fatal("unexpected callback response")
			}
		}
		return nil
	})
	calls := 0
	client.http.Transport = transport(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.URL.Scheme+"://"+r.URL.Host != origin {
			t.Fatal("unexpected upstream")
		}
		if r.Method == "POST" {
			if err := r.ParseForm(); err != nil || r.Form.Get("client_id") != clientID {
				t.Fatal("bad form")
			}
		}
		switch r.URL.Path {
		case "/oauth/token":
			if r.Form.Get("resource") != resource {
				t.Fatal("bad target")
			}
			if r.Form.Get("grant_type") == "authorization_code" {
				hash := sha256.Sum256([]byte(r.Form.Get("code_verifier")))
				if auth.Get("code_challenge") != base64.RawURLEncoding.EncodeToString(hash[:]) ||
					r.Form.Get("redirect_uri") != auth.Get("redirect_uri") || r.Form.Get("code") != "private-code" {
					t.Fatal("invalid code exchange")
				}
			} else if r.Form.Get("refresh_token") != "renew" {
				t.Fatal("wrong refresh")
			}
			return response(200, `{"scope":"companion.agents","access_token":"access","refresh_token":"renew","expires_in":3600}`), nil
		case "/oauth/companion/agents":
			if r.Method != "GET" || r.Header.Get("Authorization") != "Bearer access" {
				t.Fatal("bad list request")
			}
			if r.URL.RawQuery == "identity=1" {
				return response(200, `{"email":"me@example.org","email_verified":true}`), nil
			}
			if r.URL.RawQuery != "" {
				t.Fatal("unexpected data sent to directory")
			}
			return response(200, `{"email":"me@example.org","email_verified":true,"desktops":[{"id":"bs_0123456789abcdef01234567","status":"ready","name":"Work","agents":[{"id":"default","name":"Pi Web","kind":"pi","running":true}]}]}`), nil
		case "/oauth/revoke":
			if r.Form.Get("token") != "renew" {
				t.Fatal("unexpected revocation")
			}
			return response(200, ""), nil
		}
		t.Fatal("unexpected request")
		return nil, nil
	})
	tokens, err := client.Authorize(ctx)
	if err != nil || time.Until(tokens.Until) < time.Minute {
		t.Fatal(err)
	}
	identity, err := client.List(ctx, tokens.Access, true)
	if err != nil || !identity.Verified || identity.Email != "me@example.org" || identity.Desktops != nil {
		t.Fatal(identity, err)
	}
	tokens, err = client.Refresh(ctx, tokens.Refresh)
	if err != nil {
		t.Fatal(err)
	}
	list, err := client.List(ctx, tokens.Access, false)
	if err != nil || len(list.Desktops) != 1 || len(list.Desktops[0].Agents) != 1 || Dashboard(list.Desktops[0].ID) != origin+"/#browsers?session=bs_0123456789abcdef01234567" {
		t.Fatal(list, err)
	}
	client.Revoke(tokens.Refresh)
	if calls != 5 {
		t.Fatal(calls)
	}
}

func TestRejectUnverifiedMalformedAndRedirects(t *testing.T) {
	client := New(nil)
	for _, body := range []string{
		`{"email":"me@example.org","email_verified":false}`,
		`{"email":"me@example.org","email_verified":true,"desktops":[{"id":"https://evil.test"}]}`,
		`{"email":"me@example.org","email_verified":true,"desktops":[{"id":"bs_0123456789abcdef01234567","name":"Work","status":"ready","agents":[{"id":"--help","kind":"hermes","name":"Test"}]}]}`,
	} {
		client.http.Transport = transport(func(*http.Request) (*http.Response, error) { return response(200, body), nil })
		if _, err := client.List(t.Context(), "access", false); err == nil {
			t.Fatal(body)
		}
	}
	client.http.Transport = transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.String() != resource {
			t.Fatal("followed redirect")
		}
		res := response(302, "")
		res.Header.Set("Location", "https://other.invalid/")
		return res, nil
	})
	if _, err := client.List(t.Context(), "access", false); err == nil {
		t.Fatal("accepted redirect")
	}
}
