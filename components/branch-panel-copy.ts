const en = {
  browse: "Browse", lockedPath: "Locked", resume: "Continued", sent: "To", received: "Received from",
  pinPanel: "Pin branch panel", unpinPanel: "Unpin branch panel",
  branches: "Branches", fork: "Fork", select: "Select", go: "Switch to branch", handoff: "Handoff", add: "Name save point", close: "Close", shared: "Shared history", before: "Before the fork", tail: "Continuation",
  search: "Search branches", searchMarks: "Search branches or save points", empty: "No matches", locked: "Branch controls are read-only while the session is running.",
  showRounds: "Show turn counts", hideRounds: "Hide turn counts", showPins: "Show save points", hidePins: "Hide save points", showHidden: "Show hidden branches", hideHidden: "Hide hidden branches",
  current: "Current", trunk: "Trunk", setTrunk: "Set as trunk", resetTrunk: "Restore default trunk", previous: "Previous branch", none: "None",
  star: "Add star", unstar: "Remove star", rename: "Rename", branchName: "Branch name", markName: "Save point name", suggest: "Generate branch title", suggestMark: "Generate save point name", noTurns: "This branch has no new turns", save: "Save", cancel: "Cancel", manage: "Manage", expand: "Expand", collapse: "Collapse",
  hidden: "Hidden", hide: "Hide branch", hideTree: "Hide entire branch", hideTail: "Hide continuation", restore: "Restore visibility", restoreParent: "Restore parent branch", protectTrunk: "Change the trunk first", protectCurrent: "Switch to another route first", restoreFirst: "Restore visibility first", undo: "Undo", didHide: "Hidden", didRestore: "Restored",
  locate: "Locate original conversation", create: "Branch from here", unmark: "Remove save point", failed: "Couldn't apply the change.", noSuggestion: "Couldn't generate a title.",
  rounds: (n: number) => `${n} ${n === 1 ? "turn" : "turns"}`,
};
const zh: typeof en = {
  browse: "浏览", lockedPath: "锁定", resume: "续写", sent: "交接给", received: "接收自",
  pinPanel: "固定分支面板", unpinPanel: "取消固定分支面板",
  branches: "分支", fork: "分叉", select: "选中", go: "切换分支", handoff: "交接", add: "命名保存点", close: "关闭", shared: "共同历史", before: "分叉前", tail: "后续",
  search: "搜索分支", searchMarks: "搜索分支或保存点", empty: "没有匹配的内容", locked: "会话运行时只能查看分支。",
  showRounds: "显示轮数", hideRounds: "收起轮数", showPins: "显示保存点", hidePins: "收起保存点", showHidden: "显示隐藏分支", hideHidden: "收起隐藏分支",
  current: "当前", trunk: "主干", setTrunk: "设为主干", resetTrunk: "恢复默认主干", previous: "上一个分支", none: "暂无",
  star: "添加星标", unstar: "取消星标", rename: "重命名", branchName: "分支名称", markName: "保存点名称", suggest: "生成分支标题", suggestMark: "生成保存点名称", noTurns: "此分支还没有新对话", save: "保存", cancel: "取消", manage: "管理", expand: "展开", collapse: "折叠",
  hidden: "已隐藏", hide: "隐藏分支", hideTree: "隐藏整条分支", hideTail: "隐藏后续讨论", restore: "恢复显示", restoreParent: "恢复上层分支", protectTrunk: "请先更换主干", protectCurrent: "请先切换到其他路线", restoreFirst: "请先恢复显示", undo: "撤销", didHide: "已隐藏", didRestore: "已恢复",
  locate: "定位原对话", create: "从此处分支", unmark: "取消标记", failed: "未能应用更改。", noSuggestion: "未能生成标题。",
  rounds: (n) => `${n} 轮`,
};

export function branchPanelCopy(locale: string) {
  return locale.startsWith("zh") ? zh : en;
}
