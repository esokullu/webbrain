package app

import (
	"context"
	"errors"
	"net/mail"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/esokullu/webbrain-systray/internal/cloudagents"
	"github.com/esokullu/webbrain-systray/internal/osutil"
	"github.com/esokullu/webbrain-systray/internal/settings"
)

type directoryClient interface {
	Authorize(context.Context) (cloudagents.Tokens, error)
	Refresh(context.Context, string) (cloudagents.Tokens, error)
	List(context.Context, string, bool) (cloudagents.Directory, error)
	Revoke(string)
}

// Protected by App.mu. One in-flight request per grant, including rotation.
type cloudAgentState struct {
	client        directoryClient
	tokens        cloudagents.Tokens
	email, status string
	desktops      []cloudagents.Desktop
	cancel        context.CancelFunc
	generation    uint64
}

func newCloudAgentState(s settings.Settings) cloudAgentState {
	return cloudAgentState{client: cloudagents.New(osutil.OpenURL), email: s.CloudAgentEmail,
		tokens: cloudagents.Tokens{Refresh: s.CloudAgentRefresh}}
}

// Only the private panel and native tray receive this projection.
type agentView struct {
	Local       []cloudagents.Agent   `json:"local,omitempty"`
	Webapp      bool                  `json:"webapp"`
	Opening     string                `json:"opening,omitempty"`
	OpenFailed  bool                  `json:"open_failed,omitempty"`
	LocalFailed bool                  `json:"local_failed,omitempty"`
	CanLink     bool                  `json:"can_link"`
	Linked      bool                  `json:"linked"`
	Email       string                `json:"email,omitempty"`
	Status      string                `json:"status,omitempty"`
	Desktops    []cloudagents.Desktop `json:"desktops,omitempty"`
}

// An empty target asks if any signed-in account supplies an email. Do not
// match display labels, filenames, aliases, disabled accounts or stale data.
func (a *App) matchesAccountLocked(target string) bool {
	if a.credsErr != "" {
		return false
	}
	for _, c := range a.creds {
		if c.Provider() == "" || c.Bool("disabled") || c.Bool("unavailable") {
			continue
		}
		email := c.Str("email", "account")
		addr, err := mail.ParseAddress(email)
		if err == nil && addr.Address == email && (target == "" || strings.EqualFold(email, target)) {
			return true
		}
	}
	return false
}

func (a *App) agentsLocked() *agentView {
	h, cloud := &a.hermes, &a.cloudAgents
	v := &agentView{CanLink: a.matchesAccountLocked(""), Webapp: h.cli.Webapp && !h.failed && !h.creating,
		Opening: h.opening, OpenFailed: h.openFailed, LocalFailed: h.failed,
		Linked: cloud.tokens.Refresh != "", Status: cloud.status}
	for _, agent := range h.cli.Agents {
		v.Local = append(v.Local, cloudagents.Agent{Kind: "hermes", ID: agent.ID, Name: agent.Name, Running: &agent.GatewayRunning})
	}
	if v.Linked {
		if cloud.email != "" && a.matchesAccountLocked(cloud.email) {
			v.Email, v.Desktops = cloud.email, cloud.desktops
		} else {
			v.Status = "mismatch"
		}
	}
	return v
}

var errMismatch = errors.New("no matching account")

func (a *App) syncCloudAgents(connect bool) {
	if a.Headless || demoMode() {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	s := &a.cloudAgents
	linked := s.tokens.Refresh != ""
	if linked && (s.email == "" || !a.matchesAccountLocked(s.email)) {
		s.desktops = nil
		return
	}
	if s.cancel != nil || connect == linked || !a.matchesAccountLocked("") {
		return
	}
	ctx, cancel := context.WithTimeout(a.ctx, 5*time.Minute)
	s.cancel = cancel
	if connect {
		s.status = "connecting"
	}
	s.generation++
	go a.loadCloudAgents(ctx, s.generation, s.tokens, s.email, connect)
}

func (a *App) loadCloudAgents(ctx context.Context, generation uint64, tokens cloudagents.Tokens, email string, connect bool) {
	client := a.cloudAgents.client
	var err error
	var listing cloudagents.Directory
	if connect {
		tokens, err = client.Authorize(ctx)
		if err == nil {
			var identity cloudagents.Directory
			identity, err = client.List(ctx, tokens.Access, true)
			email = identity.Email
			a.mu.Lock()
			match := identity.Verified && email != "" && a.matchesAccountLocked(email)
			a.mu.Unlock()
			if err == nil && !match {
				err = errMismatch
			}
		}
	} else if time.Until(tokens.Until) < time.Minute {
		var next cloudagents.Tokens
		next, err = client.Refresh(ctx, tokens.Refresh)
		if err == nil {
			tokens = next
		}
	}
	if err == nil {
		listing, err = client.List(ctx, tokens.Access, false)
		if err == nil && (!listing.Verified || !strings.EqualFold(email, listing.Email)) {
			err = errMismatch
		}
	}

	a.mu.Lock()
	s := &a.cloudAgents
	if s.generation != generation {
		a.mu.Unlock()
		if tokens.Refresh != "" {
			go client.Revoke(tokens.Refresh)
		}
		return
	}
	s.cancel()
	s.cancel = nil
	s.desktops = nil
	s.status = ""
	match := email != "" && a.matchesAccountLocked(email)
	if connect && err == nil && !match {
		err = errMismatch
	}
	switch {
	case errors.Is(err, errMismatch):
		s.status = "mismatch"
	case errors.Is(err, cloudagents.ErrDenied):
		s.status = "denied"
	case err != nil:
		s.status = "offline"
	case match:
		s.desktops = listing.Desktops
	}
	// Save rotated refresh tokens even if the subsequent list request timed out.
	// Never retain a grant from a mismatched sign-in or display stale desktops.
	if (connect && err != nil) || s.status == "mismatch" || s.status == "denied" {
		if tokens.Refresh != "" {
			go client.Revoke(tokens.Refresh)
		}
		tokens, email = cloudagents.Tokens{}, ""
	}
	if tokens.Refresh != s.tokens.Refresh {
		if saveErr := a.saveCloudLink(email, tokens.Refresh); saveErr != nil {
			if tokens.Refresh != "" {
				go client.Revoke(tokens.Refresh)
			}
			tokens, email = cloudagents.Tokens{}, ""
			s.status, s.desktops = "save_failed", nil
		}
	}
	s.email, s.tokens = email, tokens
	a.mu.Unlock()
	a.changed()
}

func (a *App) saveCloudLink(email, refresh string) error {
	_, err := a.Store.Update(func(s *settings.Settings) {
		s.CloudAgentEmail, s.CloudAgentRefresh = email, refresh
	})
	return err
}

func (a *App) disconnectCloudAgents() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	s := &a.cloudAgents
	if s.tokens.Refresh != "" {
		if err := a.saveCloudLink("", ""); err != nil {
			return err
		}
		go s.client.Revoke(s.tokens.Refresh)
	}
	if s.cancel != nil {
		s.cancel()
	}
	s.generation++
	s.cancel, s.desktops, s.tokens, s.email, s.status = nil, nil, cloudagents.Tokens{}, "", ""
	return nil
}

// Recheck membership at click time. A Cloud profile never supplies a URL,
// local CLI argument, launch ticket or desktop start command.
func (a *App) openAgent(local, desktop string) bool {
	a.mu.Lock()
	view := a.agentsLocked()
	a.mu.Unlock()
	if local != "" && desktop == "" && view.Webapp && view.Opening == "" {
		for _, agent := range view.Local {
			if agent.ID == local {
				go a.openHermes(local)
				return true
			}
		}
	}
	if desktop != "" && local == "" {
		for _, d := range view.Desktops {
			if d.ID == desktop {
				link := cloudagents.Dashboard(d.ID)
				return link != "" && osutil.OpenURL(link) == nil
			}
		}
	}
	return false
}

func (a *App) agentRoutes(api *gin.RouterGroup) {
	api.POST("/agents/connect", func(c *gin.Context) {
		a.syncCloudAgents(true)
		a.changed()
		c.JSON(200, gin.H{"ok": true})
	})
	api.POST("/agents/disconnect", func(c *gin.Context) {
		if a.disconnectCloudAgents() != nil {
			fail(c, 500, errors.New("Could not save Cloud settings"))
			return
		}
		a.changed()
		c.JSON(200, gin.H{"ok": true})
	})
	api.POST("/agents/refresh", func(c *gin.Context) {
		a.refreshHermes()
		a.syncCloudAgents(false)
		c.JSON(200, gin.H{"ok": true})
	})
	api.POST("/agents/open", func(c *gin.Context) {
		var req struct {
			Local   string `json:"local"`
			Desktop string `json:"desktop"`
		}
		if c.ShouldBindJSON(&req) != nil || !a.openAgent(req.Local, req.Desktop) {
			fail(c, 409, errors.New("Agent unavailable"))
			return
		}
		c.JSON(200, gin.H{"ok": true})
	})
}
