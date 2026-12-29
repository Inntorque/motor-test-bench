//go:build !onlineupgrade

package main

import (
	"os"
	"path/filepath"
)

func main() {
	exe, err := os.Executable()
	if err != nil {
		os.Exit(1)
	}
	root := filepath.Dir(exe)
	if err = run(root); err != nil {
		recordError(root, err)
		showError("测功机启动或更新失败。请查看软件目录 logs/launcher.log。\n" + err.Error())
		os.Exit(1)
	}
}
