# Memento Windows 远程桌面高权限（UAC 穿透）可选配置指南

默认情况下，Memento Windows 桌面端以普通用户态运行，开箱即用无需管理员权限。受 Windows UIPI（用户界面特权隔离）安全机制限制，普通用户态进程无法向管理员提权弹窗（UAC）或管理员权限窗口发送键鼠控制。

若你需要在远程控制 Windows 电脑时直接操作管理员窗口或设备管理器等高权限界面，可按以下步骤一键启用可选的高权限自启动任务（随时可卸载回退）：

## 1) 启用高权限模式

右键「开始菜单」选择「终端（管理员）」或「以管理员身份运行 PowerShell」，进入本目录执行：

```powershell
powershell -ExecutionPolicy Bypass -File .\install-remote-desktop-service.ps1 -Action Install
```

执行完成后，先从系统托盘退出当前运行的普通版 Memento，再执行：

```powershell
Start-ScheduledTask -TaskName MementoDesktopElevated
```

此后每次登录 Windows 桌面，Memento 会以高权限静默驻留托盘，远程桌面即可正常操控管理员窗口。

## 2) 查看状态与卸载回退

```powershell
# 查看当前状态
powershell -ExecutionPolicy Bypass -File .\install-remote-desktop-service.ps1 -Action Status

# 卸载并恢复普通用户态运行（需管理员 PowerShell）
powershell -ExecutionPolicy Bypass -File .\install-remote-desktop-service.ps1 -Action Uninstall
```

安全说明：
- 仅在信任的个人或受控办公 Windows 主机上启用。
- 未启用高权限任务时，所有日常非管理员应用操作均完全正常，无任何影响。
