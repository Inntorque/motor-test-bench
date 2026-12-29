//go:build onlineupgrade

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestLegacyOnlineUpgrade(t *testing.T) {
	root, old := updateFixture(t)
	dir := filepath.Join(root, "updates")
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	bundle := zipTest(t, map[string]string{appExecutable(): "fixture", "resources/app/package.json": `{"version":"1.2.0"}`})
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/bad" {
			w.Write([]byte("invalid"))
			return
		}
		w.Write(bundle)
	}))
	defer server.Close()
	hash := sha256.Sum256(bundle)
	rel := fixtureRelease()
	rel.Size = int64(len(bundle))
	rel.SHA256 = hex.EncodeToString(hash[:])
	stage := func(path string) error {
		rel.URL = server.URL + path
		manifest, key := signedTest(t, rel)
		if err := os.WriteFile(filepath.Join(root, "release-public-key.pem"), key, 0600); err != nil {
			t.Fatal(err)
		}
		return stageUpgrade(root, manifest, server.Client())
	}
	lock, err := lockRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	if err = stage("/ok"); err == nil {
		t.Fatal("accepted while launcher was running")
	}
	lock.Close()
	if err = stage("/bad"); err == nil {
		t.Fatal("accepted invalid download")
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatal("incomplete download left behind", entries, err)
	}
	if err = stage("/ok"); err != nil {
		t.Fatal(err)
	}
	if state, err := readActive(root); err != nil || state != old {
		t.Fatal("unexpected activation", state, err)
	}
	if err = stageUpgrade(root, nil, server.Client()); err == nil {
		t.Fatal("pending update was overwritten")
	}
	next, err := applyPending(root, old)
	if err != nil || next.Version != rel.Version || !next.Pending {
		t.Fatal("installed launcher could not apply upgrade", next, err)
	}
}
