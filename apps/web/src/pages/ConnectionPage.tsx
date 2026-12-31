import { useState } from "react";
import { AdEventsPanel } from "../components/AdEventsPanel";
import { McpConnectionPanel } from "../components/McpConnectionPanel";
import { WhatsappConnectionPanel } from "../components/WhatsappConnectionPanel";

const tabs = [
  { key: "whatsapp", label: "WhatsApp" },
  { key: "ads", label: "Anúncios" },
  { key: "mcp", label: "MCP / API" },
] as const;

export function ConnectionPage() {
  const [tab, setTab] = useState<(typeof tabs)[number]["key"]>("whatsapp");

  return (
    <div className="h-full overflow-y-auto bg-gray-50 p-6">
      <h1 className="mb-4 text-lg font-semibold text-gray-900">Conexão</h1>
      <div className="mb-6 flex gap-2">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            aria-pressed={tab === t.key}
            onClick={() => setTab(t.key)}
            className={`rounded-xl px-4 py-2 text-sm font-medium ${
              tab === t.key ? "bg-brand-dark text-white" : "border border-gray-200 bg-white text-gray-600 hover:bg-gray-100"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === "whatsapp" && <WhatsappConnectionPanel />}
      {tab === "ads" && <AdEventsPanel />}
      {tab === "mcp" && <McpConnectionPanel />}
    </div>
  );
}
