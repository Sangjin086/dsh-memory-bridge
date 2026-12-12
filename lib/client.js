/**
 * dsh-memory-bridge 设置页（浏览器半侧）。
 *
 * 注册方式照 dsh-memory-palace / dsh-meme：`window.__ModuleLoader__.load` 注册模块，
 * apply 里经 slots 服务挂 `settings.section`（左侧导航的「记忆桥接」项），页面用
 * react 手写表单。设置读写不走宿主 settingsScope（非 loopback 下 set() no-op），
 * 而是同源 fetch 本插件自己的 route `/dsh-memory-bridge/api`，由 host 半侧经
 * settings.describe / replace 真正持久化（revision 冲突由设置服务裁决）。
 */
window.__ModuleLoader__.load({
  id: "dsh-memory-bridge",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    let react = require("react");

    const DEFAULTS = {
      enabled: true,
      injectUserMemory: true,
      injectWorkspaceMemory: true,
      includeDailyLog: false,
      maxCharsPerFile: 3000,
      systemHeading: "【主会话长期记忆】",
      captureEnabled: true,
      captureFile: "",
      userMemoryPath: "~/.deepseek-harness/MEMORY.md",
      workspaceMemoryPath: "",
      autoFindEnabled: true,
      autoFindMaxSections: 3,
      autoFindFallback: true,
      minScore: 0.02,
      minQueryChars: 4,
      distillEnabled: false,
      distillBatchSize: 6,
      distillMemoryFile: "",
    };

    const FIELD_BOOL = new Set([
      "enabled", "injectUserMemory", "injectWorkspaceMemory", "includeDailyLog",
      "captureEnabled", "autoFindEnabled", "autoFindFallback", "distillEnabled",
    ]);
    const FIELD_NUM = new Set(["maxCharsPerFile", "autoFindMaxSections", "distillBatchSize", "minQueryChars"]);
    const FIELD_NUM_FLOAT = new Set(["minScore"]);

    // 服务端快照 → 表单草稿（全部转字符串；缺省回退 DEFAULTS）。
    function projectDraft(snap) {
      const v = snap && snap.value && typeof snap.value === "object" ? snap.value : {};
      const out = {};
      for (const [key, def] of Object.entries(DEFAULTS)) {
        const raw = v[key];
        if (FIELD_BOOL.has(key)) out[key] = raw === false ? "false" : raw === true ? "true" : def ? "true" : "false";
        else if (FIELD_NUM.has(key) || FIELD_NUM_FLOAT.has(key)) out[key] = raw != null ? String(raw) : String(def);
        else out[key] = typeof raw === "string" ? raw : def;
      }
      return out;
    }

    async function apiGet() {
      const resp = await fetch("/dsh-memory-bridge/api/settings.get", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const parsed = await resp.json().catch(() => null);
      if (!parsed || parsed.ok !== true) throw new Error(parsed?.error?.message ?? `HTTP ${resp.status}`);
      const v = parsed.value || {};
      return { value: v.value || {}, user: v.user || {}, revision: v.revision };
    }

    async function apiUpdate(section, expectedRevision) {
      const resp = await fetch("/dsh-memory-bridge/api/settings.update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ section, ...(expectedRevision !== undefined ? { expectedRevision } : {}) }),
      });
      const parsed = await resp.json().catch(() => null);
      if (!parsed || parsed.ok !== true) throw new Error(parsed?.error?.message ?? `HTTP ${resp.status}`);
      const v = parsed.value || {};
      return { value: v.value || {}, user: v.user || {}, revision: v.revision };
    }

    function BridgeSettingsSection() {
      const [remote, setRemote] = react.useState({ value: null, revision: undefined, loaded: false });
      const [draft, setDraft] = react.useState(() => projectDraft({ value: null }));
      const [dirty, setDirty] = react.useState(false);
      const [saving, setSaving] = react.useState(false);
      const [failed, setFailed] = react.useState(false);
      const [validation, setValidation] = react.useState(null);

      react.useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const full = await apiGet();
            if (alive) {
              setRemote({ value: full.value, revision: full.revision, loaded: true });
              setDraft(projectDraft({ value: full.value }));
            }
          } catch (e) {
            if (alive) setRemote((r) => ({ ...r, loaded: true }));
          }
        })();
        return () => { alive = false; };
      }, []);

      const disabled = !remote.loaded || saving;

      function edit(field, text) {
        setDraft((d) => ({ ...d, [field]: text }));
        setDirty(true);
        setFailed(false);
        if (FIELD_NUM.has(field)) {
          const ok = text.trim() === "" || (/^[1-9]\d*$/.test(text.trim()) && Number(text) >= 1);
          setValidation((v) => (ok ? (v === field ? null : v) : field));
        } else if (FIELD_NUM_FLOAT.has(field)) {
          const n = Number(text.trim());
          const ok = text.trim() === "" || (Number.isFinite(n) && n >= 0 && n <= 1);
          setValidation((v) => (ok ? (v === field ? null : v) : field));
        }
      }

      async function save() {
        if (validation) return;
        setSaving(true);
        setFailed(false);
        try {
          const section = {};
          for (const key of Object.keys(draft)) {
            const text = draft[key].trim();
            if (FIELD_BOOL.has(key)) section[key] = text === "true";
            else if (FIELD_NUM.has(key) || FIELD_NUM_FLOAT.has(key)) { if (text !== "") section[key] = Number(text); }
            else if (text !== "") section[key] = text;
          }
          const full = await apiUpdate(section, remote.revision);
          setRemote({ value: full.value, revision: full.revision, loaded: true });
          setDirty(false);
        } catch (e) {
          setFailed(true);
        } finally {
          setSaving(false);
        }
      }

      function discard() {
        setDraft(projectDraft({ value: remote.value }));
        setDirty(false);
        setFailed(false);
        setValidation(null);
      }

      const h = react.createElement;

      const sectionStyle = {
        maxWidth: "760px",
        color: "var(--dsw-alias-label-primary, #1f2329)",
        display: "flex",
        flexDirection: "column",
        gap: "12px",
      };
      const headingStyle = { margin: 0, fontSize: "18px", fontWeight: "600" };
      const introStyle = { color: "var(--dsw-alias-label-tertiary, #8a919f)", margin: 0, fontSize: "13px", lineHeight: "1.5" };
      const actionsStyle = { display: "flex", gap: "8px", alignItems: "center" };
      const btnPrimary = {
        border: "1px solid var(--dsw-alias-border-l2, #e5e7eb)",
        background: "var(--dsw-alias-bg-module-platform, #f2f3f5)",
        color: "var(--dsw-alias-label-primary, #1f2329)",
        borderRadius: "8px",
        padding: "6px 14px",
        fontSize: "13px",
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.5 : 1,
      };
      const btnAccent = {
        border: "1px solid var(--dsw-alias-brand-primary, #4b5bff)",
        background: "var(--dsw-alias-brand-primary, #4b5bff)",
        color: "var(--dsw-alias-label-primary-foreground, #fff)",
        borderRadius: "8px",
        padding: "6px 14px",
        fontSize: "13px",
        cursor: disabled || validation ? "default" : "pointer",
        opacity: disabled || validation ? 0.5 : 1,
      };
      const groupStyle = {
        border: "0.5px solid var(--dsw-alias-border-l4, #e5e7eb)",
        borderRadius: "16px",
        background: "var(--dsw-alias-bg-layer-3, #fafafa)",
        padding: "0 16px",
      };
      const groupTitleStyle = { fontSize: "14px", fontWeight: "600", margin: "0", padding: "14px 0 2px 0" };
      const fieldStyle = {
        display: "flex",
        flexDirection: "column",
        gap: "6px",
        padding: "12px 0",
        borderTop: "1px solid var(--dsw-alias-border-l2, #e5e7eb)",
      };
      const headStyle = { display: "flex", alignItems: "center", gap: "8px" };
      const labelStyle = {
        minWidth: "0",
        color: "var(--dsw-alias-label-primary, #1f2329)",
        flex: 1,
        fontSize: "13px",
        fontWeight: "500",
        lineHeight: "1.5",
      };
      const hintStyle = { color: "var(--dsw-alias-label-tertiary, #8a919f)", margin: 0, fontSize: "12px", lineHeight: "1.5" };
      const errStyle = { color: "var(--dsw-alias-label-error, #d54941)", margin: 0, fontSize: "12px", lineHeight: "1.5" };
      const badgeStyle = {
        whiteSpace: "nowrap",
        color: "var(--dsw-alias-label-tertiary, #8a919f)",
        borderRadius: "999px",
        padding: "1px 8px",
        fontSize: "11px",
        fontWeight: "500",
        lineHeight: "17px",
      };
      const inputStyle = {
        boxSizing: "border-box",
        width: "100%",
        border: "1px solid var(--dsw-alias-border-l2, #e5e7eb)",
        background: "var(--dsw-alias-bg-layer-3, #fafafa)",
        height: "34px",
        font: "inherit",
        color: "var(--dsw-alias-label-primary, #1f2329)",
        borderRadius: "8px",
        padding: "0 12px",
        fontSize: "13px",
        lineHeight: "1.5",
      };
      const checkboxStyle = {
        width: "18px",
        height: "18px",
        margin: "0",
        accentColor: "var(--dsw-alias-brand-primary, #4b5bff)",
        flexShrink: 0,
        flexGrow: 0,
        alignSelf: "center",
      };
      const toggleStyle = {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "12px",
        padding: "12px 0",
        borderTop: "1px solid var(--dsw-alias-border-l2, #e5e7eb)",
      };

      const toggle = (label, hint, field) =>
        h("div", { style: toggleStyle }, [
          h("div", { style: { flexShrink: 1, minWidth: 0 } }, [
            h("p", { style: { ...labelStyle, margin: 0 } }, label),
            h("p", { style: hintStyle }, hint),
          ]),
          h("input", {
            type: "checkbox",
            checked: draft[field] === "true",
            disabled,
            style: checkboxStyle,
            onChange: (e) => edit(field, e.target.checked ? "true" : "false"),
          }),
        ]);

      const row = (label, hint, control, field) =>
        h("div", { style: fieldStyle }, [
          h("div", { style: headStyle }, [
            h("label", { style: labelStyle }, label),
            dirty && field ? h("span", { style: badgeStyle }, "未保存") : null,
          ]),
          control,
          hint ? h("p", { style: hintStyle }, hint) : null,
        ]);

      const num = (field) => ({
        type: "text",
        inputMode: "numeric",
        value: draft[field],
        disabled,
        style: {
          ...inputStyle,
          borderColor: validation === field
            ? "var(--dsw-alias-label-error, #d54941)"
            : "var(--dsw-alias-border-l2, #e5e7eb)",
        },
        onChange: (e) => edit(field, e.target.value),
      });

      const text = (field, placeholder) => ({
        type: "text",
        value: draft[field],
        disabled,
        placeholder,
        style: inputStyle,
        onChange: (e) => edit(field, e.target.value),
      });

      return h("div", { className: "mb-settings", style: sectionStyle }, [
        h("style", null,
          ".mb-settings input[type=checkbox]{width:18px!important;height:18px!important;margin:0;flex-shrink:0!important;cursor:pointer;}" +
          ".mb-settings .mb-group > *:first-child{border-top:0!important;padding-top:0!important;}"
        ),
        h("div", { style: { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "12px" } }, [
          h("div", null, [
            h("h3", { style: headingStyle }, "记忆桥接"),
            h("p", { style: introStyle }, "主会话长期记忆（memory-palace 管理的 Markdown）与桌宠记忆之间的桥接：对话前按话题自动检索相关记忆段落注入桌宠上下文；桌宠问答落一份桥接缓存，可选攒批自动提炼成 pet-memory.md。保存后立即生效，无需重启。"),
          ]),
          h("div", { style: actionsStyle }, [
            h("button", { type: "button", style: btnPrimary, disabled, onClick: discard }, "放弃"),
            h("button", { type: "button", style: btnAccent, disabled: disabled || validation, onClick: save }, saving ? "保存中…" : "保存"),
          ]),
        ]),
        failed ? h("p", { style: errStyle }, "保存失败：设置服务没有接受这些值，请检查后重试。") : null,
        validation ? h("p", { style: errStyle }, "有字段的值不合法（下限 0–1，字数为正整数），已标红。") : null,

        h("div", { className: "mb-group", style: groupStyle }, [
          h("p", { style: groupTitleStyle }, "桥接开关"),
          toggle("总开关", "关闭后不向桌宠注入主会话记忆，也不落桥接缓存。", "enabled"),
          toggle("注入用户级记忆", "召回时带上用户级 MEMORY.md（跨项目偏好 / 硬约束）。", "injectUserMemory"),
          toggle("注入项目级记忆", "召回时带上项目级 MEMORY.md（当前工作区约定 / 决策 / 踩坑）。", "injectWorkspaceMemory"),
          toggle("注入今日日志", "把今日工作日志也注入桌宠上下文。默认关闭：日志较长，容易撑爆桌宠上下文。", "includeDailyLog"),
        ]),

        h("div", { className: "mb-group", style: groupStyle }, [
          h("p", { style: groupTitleStyle }, "召回与注入"),
          toggle("自动检索", "按桌宠本轮说的话，从记忆文件里挑相关段落注入（本地字符匹配，不调用模型）；关闭则注入整文件（受字数上限截断）。", "autoFindEnabled"),
          row("每文件最多取几段", "自动检索时每个记忆文件最多取几段。", h("input", num("autoFindMaxSections")), "autoFindMaxSections"),
          toggle("无命中回退整文件", "自动检索没命中任何段落时，是否回退为注入整文件（受字数上限截断）。", "autoFindFallback"),
          row("检索相似度下限", "Dice 系数 0–1：低于此分判未命中，避免极短输入撞出无关记忆。", h("input", num("minScore")), "minScore"),
          row("查询最短字数", "清洗后不足此长度的输入不进检索，直接走回退整文件逻辑。", h("input", num("minQueryChars")), "minQueryChars"),
          row("每文件字符上限", "每个记忆文件注入时的字符上限（各自独立截断，不是总量封顶）。", h("input", num("maxCharsPerFile")), "maxCharsPerFile"),
          row("注入段落标题", "拼在记忆正文之前的标题。", h("input", text("systemHeading", "【主会话长期记忆】")), "systemHeading"),
        ]),

        h("div", { className: "mb-group", style: groupStyle }, [
          h("p", { style: groupTitleStyle }, "流水缓存"),
          toggle("缓存开关", "桌宠每轮问答落盘后，是否追加一份到桥接 JSONL 缓存（不回写主会话 Markdown）。", "captureEnabled"),
          row("缓存文件路径", "留空 = <DSH_HOME>/storages/dsh-memory-bridge/pet-capture.jsonl。", h("input", text("captureFile", "<DSH_HOME>/storages/dsh-memory-bridge/pet-capture.jsonl")), "captureFile"),
        ]),

        h("div", { className: "mb-group", style: groupStyle }, [
          h("p", { style: groupTitleStyle }, "记忆路径"),
          row("用户级记忆文件", "用户级 MEMORY.md 路径（支持 ~ 展开）。", h("input", text("userMemoryPath", "~/.deepseek-harness/MEMORY.md")), "userMemoryPath"),
          row("项目级记忆文件", "项目级 MEMORY.md 路径（支持 ~，可给 MEMORY.md 文件或工作区目录）；留空 = 自动探测工作区，再回退 <cwd>。", h("input", text("workspaceMemoryPath", "留空自动探测")), "workspaceMemoryPath"),
        ]),

        h("div", { className: "mb-group", style: groupStyle }, [
          h("p", { style: groupTitleStyle }, "自动提炼"),
          toggle("提炼开关", "开启后攒够 N 条桌宠问答调一次模型，把要点写进 pet-memory.md；关闭则只留原始 JSONL 流水，不调模型、不烧 token。", "distillEnabled"),
          row("攒批条数", "桌宠问答攒到这么多条才触发一次提炼。", h("input", num("distillBatchSize")), "distillBatchSize"),
          row("提炼记忆文件", "留空 = <DSH_HOME>/storages/dsh-memory-bridge/pet-memory.md。", h("input", text("distillMemoryFile", "<DSH_HOME>/storages/dsh-memory-bridge/pet-memory.md")), "distillMemoryFile"),
        ]),
      ]);
    }

    function apply(ctx) {
      const slots = typeof ctx.get === "function" ? ctx.get("slots") : ctx.slots;
      if (slots === undefined) return;
      slots.inject("settings.section", () => slots.register(
        { name: "settings.section", id: "memory-bridge", order: 21, label: "记忆桥接" },
        (props) => react.createElement(BridgeSettingsSection, { ctx }),
      ));
    }

    exports.apply = apply;
    exports.inject = ["slots"];
    return module.exports;
  },
});
