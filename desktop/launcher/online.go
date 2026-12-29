//go:build onlineupgrade

package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"time"
)

// Populated at build time with the same signed envelope distributed to normal clients.
var signedManifest string

func main() {
	if err := upgrade(); err != nil {
		showError("未准备更新。" + err.Error())
		os.Exit(1)
	}
	showInfo("已下载并校验更新。请从原来的“测功机”入口启动，完成升级。")
}

func upgrade() error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	manifest, err := base64.StdEncoding.DecodeString(signedManifest)
	if err != nil {
		return err
	}
	client := &http.Client{Timeout: 15 * time.Minute, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if req.URL.Scheme != "https" || len(via) >= 10 {
			return errors.New("更新重定向无效")
		}
		return nil
	}}
	return stageUpgrade(filepath.Dir(exe), manifest, client)
}

// Only stage a verified update. The installed launcher owns activation, backup and rollback.
func stageUpgrade(root string, manifest []byte, client *http.Client) error {
	lock, err := lockRoot(root)
	if err != nil {
		if lockBusy(err) {
			return errors.New("请先退出测功机。")
		}
		return err
	}
	defer lock.Close()
	state, err := readActive(root)
	if err != nil {
		return fmt.Errorf("请将升级工具放在原测功机的 active.json 所在目录。%w", err)
	}
	dir := filepath.Join(root, "updates")
	if state.Pending {
		return errors.New("请先启动测功机，完成上次更新。")
	}
	for _, name := range []string{"pending.json", "rollback.json"} {
		if _, err := os.Lstat(filepath.Join(dir, name)); err == nil {
			return errors.New("请先启动测功机，完成上次更新。")
		} else if !os.IsNotExist(err) {
			return err
		}
	}
	key, err := os.ReadFile(filepath.Join(root, "release-public-key.pem"))
	if err != nil {
		return err
	}
	rel, err := verifyRelease(manifest, key)
	if err != nil {
		return err
	}
	if !newer(rel.Version, state.Version) {
		return fmt.Errorf("当前版本 %s 无需升级到 %s。", state.Version, rel.Version)
	}
	u, err := url.Parse(rel.URL)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return errors.New("更新地址必须使用 HTTPS")
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	fmt.Printf("正在下载测功机 %s …\n", rel.Version)
	response, err := client.Get(rel.URL)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("更新包下载失败（HTTP %d）", response.StatusCode)
	}
	file, err := os.CreateTemp(dir, "upgrade-*.part")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(file, hash), io.LimitReader(response.Body, rel.Size+1))
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if n != rel.Size || hex.EncodeToString(hash.Sum(nil)) != rel.SHA256 {
		return errors.New("更新包校验失败。")
	}
	if err = replaceFile(file.Name(), filepath.Join(dir, rel.SHA256+".zip")); err != nil {
		return err
	}
	return writeJSON(filepath.Join(dir, "pending.json"), json.RawMessage(manifest))
}
