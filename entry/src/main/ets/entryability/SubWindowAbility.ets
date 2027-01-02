/**
 * PC/2in1 独立功能窗口 Ability（multiton 多实例）
 *
 * 背景（华为开发者文档《窗口类型开发概述》/《子窗口开发指导》）：
 * - 应用子窗口（SubWindow）在「任务管理界面（多任务中心）」不会以独立任务卡片显示，
 *   且系统不提供可恢复的最小化能力（对子窗口调用 minimize 只是隐藏，无法从 dock 恢复），
 *   PC 标题栏因而只有最大化/关闭两键、且多任务界面看不到这些页面。
 * - 只有 UIAbility 的主窗口会以独立任务卡片进入任务管理界面，并自带完整
 *   最小化/最大化/关闭三键（最小化后可随时从 dock 恢复）。
 *
 * 因此 PC 形态下每个功能窗口改由独立 SubWindowAbility 实例承载：
 * 启动方（SubWindowManager）通过 startAbility 传入窗口配置（nwKey / nwConfig / nwLeft / nwTop），
 * 本 Ability 在主窗口就绪后把系统标题栏三键显式设为全部可见、设置尺寸与位置、登记到
 * SubWindowManager，再加载既有的 pages/SubWindow 页面（其页面配置经 pending 队列下发）。
 */

import { UIAbility, Want, AbilityConstant, common, bundleManager } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { SubWindowManager, SubWindowConfig } from '../window/SubWindowManager';

export default class SubWindowAbility extends UIAbility {
  private config: SubWindowConfig | null = null;
  private key: string = '';
  private left: number = 120;
  private top: number = 80;

  onCreate(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    try {
      const params: Record<string, Object> | undefined = want.parameters;
      if (params === undefined || params === null) {
        return;
      }
      const keyRaw: string = String(params['nwKey'] ?? '');
      const raw: string = String(params['nwConfig'] ?? '');
      if (raw.length === 0) {
        return;
      }
      const parsed = JSON.parse(raw) as Record<string, Object>;
      const key: string = String(parsed['key'] ?? keyRaw);
      if (key.length === 0) {
        return;
      }
      const width: number = Number(parsed['width'] ?? 1280);
      const height: number = Number(parsed['height'] ?? 800);
      this.config = {
        key: key,
        title: String(parsed['title'] ?? 'NeoWarp'),
        url: String(parsed['url'] ?? ''),
        width: width > 0 ? width : 1280,
        height: height > 0 ? height : 800
      };
      this.key = key;
      const l: number = Number(params['nwLeft'] ?? 120);
      const t: number = Number(params['nwTop'] ?? 80);
      this.left = isNaN(l) ? 120 : l;
      this.top = isNaN(t) ? 80 : t;
    } catch (_e) {
      this.config = null;
    }
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    const cfg: SubWindowConfig | null = this.config;
    if (cfg === null || cfg.key.length === 0) {
      // 配置缺失：结束自身避免留下空窗口任务
      (this.context as common.UIAbilityContext).terminateSelf().catch((_e: Object): void => {});
      return;
    }
    let win: window.Window | null = null;
    try {
      win = windowStage.getMainWindowSync();
    } catch (_e) {
      win = null;
    }
    if (win === null) {
      (this.context as common.UIAbilityContext).terminateSelf().catch((_e: Object): void => {});
      return;
    }
    // 主窗口系统标题栏：显式确保 最小化/最大化/关闭 三键全部显示
    try {
      win.setWindowDecorVisible(true);
    } catch (_e) { /* 形态不支持时保持默认 */ }
    try {
      win.setWindowDecorHeight(37);
    } catch (_e) { /* 非自由窗口忽略 */ }
    try {
      // (isMaximizeButtonVisible, isMinimizeButtonVisible, isCloseButtonVisible)
      win.setWindowTitleButtonVisible(true, true, true);
    } catch (_e) { /* 不支持时系统默认三键 */ }
    try {
      win.setSupportedWindowModes([
        bundleManager.SupportWindowMode.FULL_SCREEN,
        bundleManager.SupportWindowMode.SPLIT,
        bundleManager.SupportWindowMode.FLOATING
      ]).catch((_e: Object): void => { /* 形态不支持时忽略 */ });
    } catch (_e) { /* 形态不支持时忽略 */ }
    win.setWindowTitle(cfg.title).catch((_e: Object): void => { /* 窗口已销毁 */ });
    // 尺寸/位置与旧子窗口路径保持一致
    win.resize(cfg.width, cfg.height).catch((_e: Object): void => { /* 受限时保持系统默认 */ });
    win.moveWindowTo(this.left, this.top).catch((_e: Object): void => { /* 受限时保持默认位置 */ });

    // 登记独立窗口：SubWindowManager 将配置 push 到 pending 队列并写入 windows 表，
    // 随后 pages/SubWindow 的 aboutToAppear 通过 consumeConfig() 取走配置（pageMode=false）
    SubWindowManager.get().bindAbilityWindow(cfg, this.context as common.UIAbilityContext, win);
    windowStage.loadContent('pages/SubWindow').catch((_e: Object): void => {
      SubWindowManager.get().unbindAbilityWindow(this.key, this.context as common.UIAbilityContext);
      (this.context as common.UIAbilityContext).terminateSelf().catch((_e2: Object): void => {});
    });
  }

  onWindowStageDestroy(): void {
    SubWindowManager.get().unbindAbilityWindow(this.key, this.context as common.UIAbilityContext);
  }

  onDestroy(): void {
    SubWindowManager.get().unbindAbilityWindow(this.key, this.context as common.UIAbilityContext);
  }
}
