package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/esokullu/webbrain-systray/internal/cloudagents"
	"github.com/esokullu/webbrain-systray/internal/core"
	"github.com/esokullu/webbrain-systray/internal/hermes"
	"github.com/esokullu/webbrain-systray/internal/tray"
)

const testDesktop = "bs_1234567890abcdef12345678"

type fakeDirectory struct {
	email            string
	err              error
	lists            int
	revoked          chan string
	started, release chan struct{}
}

func (f *fakeDirectory) Authorize(context.Context) (cloudagents.Tokens, error) {
	return cloudagents.Tokens{Refresh: "initial-private", Access: "access-private", Until: time.Now().Add(time.Hour)}, nil
}
func (f *fakeDirectory) Refresh(context.Context, string) (cloudagents.Tokens, error) {
	return cloudagents.Tokens{Refresh: "renewed-private", Access: "access-private", Until: time.Now().Add(time.Hour)}, nil
}
func (f *fakeDirectory) Revoke(s string) { f.revoked <- s }
func (f *fakeDirectory) List(_ context.Context, _ string, identity bool) (cloudagents.Directory, error) {
	d := cloudagents.Directory{Email: f.email, Verified: true}
	if !identity {
		f.lists++
		if f.started != nil {
			close(f.started)
			<-f.release
		}
		d.Desktops = []cloudagents.Desktop{{ID: testDesktop, Name: "Work", Status: "ready",
			Agents: []cloudagents.Agent{{Kind: "hermes", Name: "Writer", ID: "writer"}, {Kind: "pi", Name: "Pi Web", ID: "default"}}}}
	}
	return d, f.err
}

func testDirectory(t *testing.T) (*App, *fakeDirectory) {
	t.Helper()
	t.Setenv("WBC_DEMO", "")
	a := newTestApp(t, "test")
	t.Cleanup(a.cancel)
	a.creds = []core.Credential{{Raw: map[string]any{"provider": "codex", "email": " Me@Example.org "}}}
	f := &fakeDirectory{email: "me@example.org", revoked: make(chan string, 3)}
	a.cloudAgents.client = f
	return a, f
}

func syncDirectory(t *testing.T, a *App, connect bool) *agentView {
	t.Helper()
	changed, unsubscribe := a.Subscribe()
	defer unsubscribe()
	a.syncCloudAgents(connect)
	select {
	case <-changed:
		return a.Snapshot().Agents
	case <-time.After(2 * time.Second):
		t.Fatal("no directory update")
	}
	return nil
}

func TestAgentsSignedInAccountOnly(t *testing.T) {
	a, f := testDirectory(t)
	for _, raw := range []map[string]any{
		{"email": f.email}, {"provider": "codex", "label": f.email, "name": f.email},
		{"provider": "codex", "email": f.email, "disabled": true}, {"provider": "codex", "email": f.email, "unavailable": true},
		{"provider": "codex", "email": "<me@example.org>"}, {"provider": "codex", "email": "me+other@example.org"},
	} {
		a.creds = []core.Credential{{Raw: raw}}
		if a.matchesAccountLocked(f.email) {
			t.Fatalf("matched %v", raw)
		}
	}
	a.creds = []core.Credential{{Raw: map[string]any{"provider": "codex", "email": "other@example.org"}}}
	v := syncDirectory(t, a, true)
	if v.Status != "mismatch" || v.Linked || len(v.Desktops) > 0 || f.lists != 0 || a.Store.Get().CloudAgentRefresh != "" {
		t.Fatalf("mismatch should not load agent metadata: %+v", v)
	}
	select {
	case <-f.revoked:
	case <-time.After(time.Second):
		t.Fatal("should revoke mismatched grant")
	}
}

func TestJointAgentViewAndRotation(t *testing.T) {
	a, f := testDirectory(t)
	v := syncDirectory(t, a, true)
	if !v.Linked || v.Email != f.email || len(v.Desktops) != 1 || len(v.Local) != 0 {
		t.Fatalf("cloud only: %+v", v)
	}
	a.hermes = hermesState{checked: time.Now(), cli: hermes.Installation{Path: "/private/bin/hermes", Webapp: true,
		Agents: []hermes.Agent{{Name: "Writer", ID: "writer", GatewayRunning: true}}}}
	snap := a.Snapshot()
	if len(snap.Agents.Local) != 1 || len(snap.Agents.Desktops[0].Agents) != 2 {
		t.Fatal(snap.Agents)
	}
	data, err := json.Marshal(snap)
	if err != nil || strings.Contains(string(data), "-private") || strings.Contains(string(data), "/private/bin/") {
		t.Fatal("private state leaked")
	}
	for _, menu := range []func(MenuActions) []tray.Item{a.Menu, a.LinuxMenu} {
		rows := menu(MenuActions{})
		found := false
		for _, row := range rows {
			if row.Title == "WebBrain Cloud (2)" && strings.Contains(row.Children[0].Title, "Writer") {
				found = true
			}
		}
		if !found {
			t.Fatal("cloud agents missing in tray")
		}
	}
	a.credsErr = "offline"
	a.syncCloudAgents(false)
	if got := a.Snapshot().Agents; len(got.Desktops) != 0 || len(got.Local) != 1 || got.Email != "" {
		t.Fatal("stale credentials should hide Cloud rows")
	}
	a.credsErr = ""
	// Simulate restarting the app. A temporary directory outage immediately
	// after token rotation must not lose the new refresh token.
	a.cloudAgents = newCloudAgentState(a.Store.Get())
	a.cloudAgents.client = f
	f.err = errors.New("offline")
	v = syncDirectory(t, a, false)
	if v.Status != "offline" || !v.Linked || len(v.Local) != 1 || len(v.Desktops) != 0 || a.Store.Get().CloudAgentRefresh != "renewed-private" {
		t.Fatal(v)
	}
	f.err = nil
	v = syncDirectory(t, a, false)
	if len(v.Desktops) != 1 {
		t.Fatal(v)
	}
	a.creds = nil
	if a.openAgent("", testDesktop) || len(a.Snapshot().Agents.Desktops) != 0 {
		t.Fatal("cloud remained usable after logout")
	}
	if err := a.disconnectCloudAgents(); err != nil || a.Store.Get().CloudAgentRefresh != "" || a.Store.Get().CloudAgentEmail != "" {
		t.Fatal("disconnect failed")
	}
}

func TestDisconnectDuringCloudSignIn(t *testing.T) {
	a, f := testDirectory(t)
	f.started, f.release = make(chan struct{}), make(chan struct{})
	a.syncCloudAgents(true)
	select {
	case <-f.started:
	case <-time.After(time.Second):
		t.Fatal("list did not start")
	}
	if err := a.disconnectCloudAgents(); err != nil {
		t.Fatal(err)
	}
	close(f.release)
	select {
	case <-f.revoked:
	case <-time.After(time.Second):
		t.Fatal("late grant was not revoked")
	}
	if v := a.Snapshot().Agents; v.Linked || len(v.Desktops) != 0 {
		t.Fatal("late result restored the link")
	}
}

func TestAgentRoutesArePrivateAndRequireKnownTargets(t *testing.T) {
	a, _ := testDirectory(t)
	a.hermes.cli.Webapp = true
	e := gin.New()
	a.routes(e)
	post := func(path, payload string, auth bool) int {
		req := httptest.NewRequest("POST", "http://127.0.0.1:8327/companion/api/agents/"+path, strings.NewReader(payload))
		req.RemoteAddr = "127.0.0.1:12345"
		if auth {
			req.Header.Set("X-Companion-Key", a.Store.Get().PanelToken)
		}
		w := httptest.NewRecorder()
		e.ServeHTTP(w, req)
		return w.Code
	}
	for _, action := range []string{"connect", "disconnect", "refresh", "open"} {
		if post(action, "", false) != 401 {
			t.Fatal("unguarded action", action)
		}
	}
	for _, body := range []string{`{"local":"writer"}`, `{"desktop":"https://evil.test"}`, `{"local":"--help"}`, `{"local":"writer","desktop":"both"}`} {
		if post("open", body, true) != 409 {
			t.Fatal("unexpected agent accepted", body)
		}
	}
	a.Headless = true
	e = gin.New()
	a.routes(e)
	if a.Snapshot().Agents != nil || post("connect", "", true) != 404 {
		t.Fatal("agents available in headless mode")
	}
}
