"use client";

import { useId, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { isExtensionGrantToolName, resolveSubagentExtensionGrants, type SubagentExtensionGrant } from "@/lib/subagent-extension-grants";
import type { SubagentResourceItem } from "@/lib/subagent-resource-catalog";
import { ConfigButton } from "./SettingsUi";

export interface AgentExtensionToolGrantsProps {
  grants: SubagentExtensionGrant[];
  allow?: string[];
  deny?: string[];
  onGrant: (grant: SubagentExtensionGrant, defaultOnly?: boolean) => void;
}

function ExtensionGrantRow({ item, grant, rule, disabled, onGrant }: {
  item: SubagentResourceItem;
  grant?: SubagentExtensionGrant;
  rule: { all: boolean; tools: string[]; denyAll: boolean; denied: string[] };
  disabled: boolean;
  onGrant: AgentExtensionToolGrantsProps["onGrant"];
}) {
  const { t } = useI18n();
  const id = useId();
  const [toolName, setToolName] = useState("");
  const current = grant?.tools ?? (rule.all ? "all" : rule.tools);
  const all = current === "all";
  const names = [...new Set([...item.toolNameHints ?? [], ...rule.tools, ...rule.denied, ...all ? [] : current])].sort();
  const blocked = (name: string) => rule.denyAll || rule.denied.includes(name);
  const edit = (tools: SubagentExtensionGrant["tools"]) => {
    if (item.toolGrantOwner && !disabled && !rule.denyAll) onGrant({ owner: item.toolGrantOwner, tools });
  };
  const exact = toolName.trim();
  const add = () => {
    if (!all && isExtensionGrantToolName(exact) && !blocked(exact) && !current.includes(exact)) {
      edit([...current, exact].sort());
      setToolName("");
    }
  };
  const label = all ? t("agents.extensionAccess.all") : t("agents.extensionAccess.custom");
  const summary = rule.denyAll ? t("agents.extensionAccess.blocked") : !all && !current.some((name) => !blocked(name)) ? t("agents.extensionAccess.none") : label;
  return (
    <details className="agents-extension-grant" data-owner={item.toolGrantOwner}>
      <summary><span>{item.name}</span><span>{summary}</span></summary>
      <fieldset disabled={disabled || rule.denyAll} aria-describedby={`${id}-path`}>
        <legend className="sr-only">{item.name} · {t("agents.extensionAccess.title")}</legend>
        <code id={`${id}-path`}>{item.path}</code>
        <label className="agents-extension-choice">
          <input type="radio" name={`${id}-mode`} checked={all} onChange={() => edit("all")} />
          <span>{t("agents.extensionAccess.all")}<small>{t("agents.extensionAccess.allHint")}</small></span>
        </label>
        <label className="agents-extension-choice">
          <input type="radio" name={`${id}-mode`} checked={!all} onChange={() => edit([])} />
          <span>{t("agents.extensionAccess.custom")}<small>{t("agents.extensionAccess.customHint")}</small></span>
        </label>
        {!all && <>
          <small>{t("agents.extensionAccess.staticHint")}</small>
          <div className="agents-extension-tool-list">
            {names.map((name) => <label className="agents-extension-choice" key={name}>
              <input type="checkbox" disabled={blocked(name)} checked={!blocked(name) && current.includes(name)}
                onChange={(event) => edit(event.target.checked ? [...current, name].sort() : current.filter((tool) => tool !== name))} />
              <code>{name}</code>{blocked(name) && <small>{t("agents.extensionAccess.blocked")}</small>}
            </label>)}
          </div>
          <div className="agents-extension-tool-add">
            <input aria-label={t("agents.extensionAccess.toolName")} placeholder={t("agents.extensionAccess.toolName")} value={toolName}
              onChange={(event) => setToolName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); add(); } }} />
            <ConfigButton size="small" disabled={!isExtensionGrantToolName(exact) || blocked(exact) || current.includes(exact)} onClick={add}>{t("agents.extensionAccess.add")}</ConfigButton>
          </div>
        </>}
        {rule.denyAll && <small>{t("agents.extensionAccess.blocked")}</small>}
        {all && !rule.denyAll && rule.denied.length > 0 && <small>{t("agents.extensionAccess.excluded", { tools: rule.denied.join(", ") })}</small>}
      </fieldset>
    </details>
  );
}

export function AgentExtensionToolGrants({ items, grants, allow, deny, disabled, onGrant }: AgentExtensionToolGrantsProps & { items: SubagentResourceItem[]; disabled: boolean }) {
  const { t } = useI18n();
  const roster = items.map((item) => ({ path: item.path, alternatePath: item.identity, grantFileKey: item.toolGrantFileKey,
    sourceInfo: item.metadata, tools: new Map<string, unknown>(), item,
  }));
  const rules = resolveSubagentExtensionGrants(roster, allow ?? ["ext:*"], deny ?? [], grants, ({ item }) => item.toolGrantOwner);
  const hasLegacy = allow !== undefined || !!deny?.length;
  const missing = grants.filter((grant) => !items.some((item) => item.toolGrantOwner === grant.owner));
  if (!items.length && !hasLegacy && !missing.length) return null;
  return <section className="agents-extension-grants" aria-label={t("agents.extensionAccess.title")}>
    <strong>{t("agents.extensionAccess.title")}</strong>
    {items.length > 0 && <small>{t("agents.extensionAccess.newSessions")}</small>}
    {[...rules].map(([{ item }, rule]) => <ExtensionGrantRow key={item.identity} item={item} rule={rule}
      grant={grants.find((grant) => grant.owner === item.toolGrantOwner)}
      disabled={disabled || !item.toolGrantOwner || items.filter((entry) => entry.toolGrantOwner === item.toolGrantOwner).length !== 1} onGrant={onGrant} />)}
    {(hasLegacy || missing.length > 0) && <details className="agents-extension-grant">
      <summary>{t("agents.extensionAccess.saved")}</summary>
      {allow !== undefined && <div>{t("agents.extensionAccess.allowRules")}: <code>{allow.join(", ") || t("agents.extensionAccess.none")}</code></div>}
      {deny && deny.length > 0 && <div>{t("agents.extensionAccess.denyRules")}: <code>{deny.join(", ")}</code></div>}
      {missing.length > 0 && <div>{t("agents.extensionAccess.dormant", { count: missing.length })}</div>}
    </details>}
  </section>;
}
