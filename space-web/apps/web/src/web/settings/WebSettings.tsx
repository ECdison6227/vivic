import { useEffect, useRef, useState } from "react";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";
import type { ReactNode } from "react";
import type { CoreApi } from "../coreApi";
import {
  AboutPage, AccountsPage, DataPage, FeedbackPage, LogoutPage, MemoryPage, PreferencesPage, ProfilePage,
  DiagnosticsPage, DisplaysPage, SchedulesPage, SecurityPage, SettingsCard, SettingsRow, UsagePage, UsageSummary, type Persona,
} from "./SettingsPages";
import { themes, type WebTheme } from "./useWebTheme";
import "./settings.css";

const items = {
  usage: ["用量", "chart", "模型 token 费用 套餐"],
  profile: ["个人资料", "person", "称呼 人设 对话风格 名称"],
  schedules: ["提醒与定时任务", "schedule", "计划 日程 简报"],
  accounts: ["账户", "link", "邮箱 飞书 mcp 连接"],
  displays: ["电视和网页", "computer", "屏幕 大屏 设备 投屏"],
  preferences: ["外观", "eye", "主题 深色 浅色 自动 跟随系统"],
  notifications: ["通知", "alert", "推送 权限"],
  advanced: ["高级", "gear", "系统偏好"],
  model: ["聊天模型", "memory", "模型 provider"],
  remote: ["远程访问", "web", "外出 Tailscale"],
  agent: ["替你办事", "research", "自动化 agent"],
  browser: ["它的浏览器", "computer", "登录 网站 Chrome"],
  passwords: ["密码库", "key", "密钥 凭据"],
  cards: ["卡片", "card", "全部卡片 看板 面板"],
  bin: ["回收站", "trash", "归档 删除 恢复"],
  updates: ["版本与检查更新", "download", "Core 版本 升级"],
  diagnostics: ["诊断信息", "info", "日志 连接 错误"],
  memory: ["记忆", "memory", "记住 暂停"],
  security: ["安全", "security", "会话 设备"],
  data: ["数据与隐私", "file", "数据管理 导出 清空 空间"],
  feedback: ["提交反馈", "chat", "报告 建议"],
  about: ["关于", "info", "版本 开源"],
  logout: ["退出登录", "sign-out", "登出"],
} as const;
type Page = keyof typeof items;
const groups: Page[][] = [
  ["usage"], ["profile", "schedules", "accounts", "displays"],
  ["preferences", "notifications", "memory", "security"], ["advanced", "about"],
];
const advanced: Page[] = ["model", "remote", "agent", "browser", "passwords", "cards", "data"];
const about: Page[] = ["updates", "feedback", "diagnostics"];
const phoneSettings: Page[] = ["notifications", "model", "remote", "agent", "browser", "passwords", "bin"];

export function WebSettings({ api, theme, setTheme, onClose, onProfile, cards, schedulesVersion }: {
  api: CoreApi; theme: WebTheme; setTheme(value: WebTheme): void; onClose(): void;
  onProfile(persona: Persona): void; cards: ReactNode; schedulesVersion: number;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const searchToggle = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [history, setHistory] = useState<Page[]>([]);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const page = history.at(-1);
  const open = (next: Page) => setHistory(current => [...current, next]);
  const back = () => setHistory(current => current.slice(0, -1));
  const needle = query.normalize("NFKC").trim().toLowerCase();
  const searchable = [...groups, advanced, about, ["bin", "logout"] as Page[]];
  const visible = needle ? searchable.map(group => group.filter(key => {
    const index = items[key].join(" ").toLowerCase();
    return needle.split(/\s+/).every(term => index.includes(term));
  })) : groups;
  const rows = (pages: Page[]) => pages.map(key => <SettingsRow key={key} icon={items[key][1]} label={items[key][0]} onClick={() => open(key)}
    right={key === "preferences" ? <small>{themes.find(([value]) => value === theme)?.[1]}</small> : undefined} />);
  function close() { dialog.current?.close(); onClose(); }
  useEffect(() => {
    const current = dialog.current!;
    current.showModal();
    return () => current.close();
  }, []);
  useEffect(() => {
    dialog.current?.scrollTo(0, 0);
    if (page) heading.current?.focus({ preventScroll: true });
    else if (searching) search.current?.focus({ preventScroll: true });
  }, [page, searching]);
  function closeSearch() {
    setQuery("");
    setSearching(false);
    requestAnimationFrame(() => searchToggle.current?.focus({ preventScroll: true }));
  }
  return <dialog ref={dialog} className="web-settings" aria-labelledby="web-settings-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <div className="surface-backdrop" aria-hidden="true" />
    <button type="button" className="web-round web-settings-close" aria-label="关闭设置" onClick={close}><SurfaceIcon name="close" /></button>
    <div className="web-settings-content">
      {page ? <header className="web-settings-header">
        <button className="web-round" type="button" aria-label="返回" onClick={back}><SurfaceIcon name="back" /></button>
        <h2 id="web-settings-title" tabIndex={-1} ref={heading}>{items[page][0]}</h2>
      </header> : <>
        <h2 id="web-settings-title" className="web-sr-only">设置</h2>
        {searching ? <div className="web-settings-search-row">
          <label className="web-settings-search"><SurfaceIcon name="search" />
            <input ref={search} type="search" aria-label="搜索设置" placeholder="搜索设置" value={query} onChange={e => setQuery(e.target.value)}
              onKeyDown={e => { if (e.key === "Escape" && !e.nativeEvent.isComposing) { e.preventDefault(); closeSearch(); } }} />
          </label>
          <button type="button" className="web-round" aria-label="关闭搜索" onClick={closeSearch}><SurfaceIcon name="close" /></button>
        </div> : <button type="button" ref={searchToggle} className="web-settings-search" onClick={() => setSearching(true)}>
          <SurfaceIcon name="search" />搜索设置
        </button>}
        {visible.every(group => !group.length) && <p role="status">没有与“{query.trim()}”匹配的设置。</p>}
        {visible.map((group, index) => !!group.length && <SettingsCard key={index}>
          {index === 0 && !needle ? <UsageSummary api={api} onOpen={() => open("usage")} /> : rows(group)}
        </SettingsCard>)}
      </>}
      {page === "usage" && <UsagePage api={api} />}
      {page === "profile" && <ProfilePage api={api} onSaved={onProfile} />}
      {page === "schedules" && <SchedulesPage api={api} version={schedulesVersion} />}
      {page === "accounts" && <AccountsPage api={api} />}
      {page === "displays" && <DisplaysPage api={api} />}
      {page === "advanced" && <SettingsCard>{rows(advanced)}</SettingsCard>}
      {page === "cards" && <><SettingsCard>{rows(["bin"])}</SettingsCard>{cards}</>}
      {page && phoneSettings.includes(page) && <p>在手机的设置中管理。</p>}
      {page === "preferences" && <PreferencesPage theme={theme} setTheme={setTheme} />}
      {page === "memory" && <MemoryPage api={api} />}
      {page === "security" && <SecurityPage api={api} onLogout={() => open("logout")} />}
      {page === "data" && <DataPage api={api} />}
      {page === "feedback" && <FeedbackPage api={api} />}
      {page === "about" && <SettingsCard>{rows(about)}</SettingsCard>}
      {page === "updates" && <AboutPage api={api} />}
      {page === "diagnostics" && <DiagnosticsPage api={api} />}
      {page === "logout" && <LogoutPage api={api} onBack={back} />}
    </div>
  </dialog>;
}
