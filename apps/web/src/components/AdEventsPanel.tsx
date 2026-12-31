import { useEffect, useState } from "react";
import { AD_EVENT_LABELS, AdEventName } from "@crm/shared";
import { api } from "../lib/api";

interface AdEventsData {
  enabled: boolean;
  qualifiedStageId: string | null;
  stages: { id: string; name: string }[];
  ads: { adId: string | null; headline: string | null; people: number; qualified: number; buyers: number; revenue: number }[];
  events: {
    id: string;
    eventName: AdEventName;
    eventTime: string;
    value: number | null;
    status: "PENDING" | "SENDING" | "SENT" | "FAILED";
    error: string | null;
    contactName: string;
  }[];
}

const ERRORS: Record<string, string> = {
  whatsapp_official_required: "Falta o WhatsApp oficial conectado, com o ID da conta (WABA) preenchido na aba WhatsApp.",
  meta_dataset_failed:
    "A Meta recusou a ligação. O mais comum é faltar a permissão whatsapp_business_manage_events no token do WhatsApp. Nada foi ligado.",
  qualified_stage_required: "Escolha antes qual etapa do Kanban significa pessoa qualificada.",
};

const STATUS = {
  PENDING: { label: "Na fila", className: "text-gray-500" },
  SENDING: { label: "Enviando", className: "text-gray-500" },
  SENT: { label: "Meta recebeu", className: "text-brand-dark" },
  FAILED: { label: "Falhou", className: "text-red-600" },
};

const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const dateTime = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });

export function AdEventsPanel() {
  const [data, setData] = useState<AdEventsData | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(request: () => Promise<{ data: AdEventsData }>) {
    setBusy(true);
    setError(null);
    try {
      setData((await request()).data);
    } catch (err) {
      const code = (err as { response?: { data?: { error?: string } } }).response?.data?.error ?? "";
      setError(ERRORS[code] ?? "Não deu certo. Atualize a página e tente de novo.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    run(() => api.get("/ad-events"));
  }, []);

  const stageName = data?.stages.find((s) => s.id === data.qualifiedStageId)?.name ?? "a etapa escolhida";

  return (
    <div className="max-w-3xl">
      <h2 className="mb-1 text-base font-semibold text-gray-900">Anúncios do Instagram e Facebook</h2>
      <p className="mb-6 text-sm text-gray-500">
        Quando alguém chega por um anúncio que abre o WhatsApp, o CRM guarda qual anúncio foi. Com os avisos ligados, ele
        também conta para a Meta, sozinho, quem avançou e quem comprou.
      </p>

      {error && (
        <p role="alert" className="mb-4 text-sm text-red-600">
          {error}
        </p>
      )}

      {data && (
        <>
          <div className="mb-6 rounded-2xl border border-gray-200 bg-white p-4 shadow-sm">
            <div className="mb-3 flex items-center justify-between gap-3">
              <p className="text-sm font-medium text-gray-900">
                Avisos para a Meta: {data.enabled ? "ligados" : "desligados"}
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={() => run(() => api.patch("/ad-events", { enabled: !data.enabled }))}
                className="rounded-xl bg-brand-dark px-4 py-2 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                {data.enabled ? "Desligar" : "Ligar"}
              </button>
            </div>
            <label className="mb-3 block text-xs text-gray-500">
              Etapa que significa “pessoa qualificada”
              <select
                value={data.qualifiedStageId ?? ""}
                disabled={busy}
                onChange={(e) => run(() => api.patch("/ad-events", { qualifiedStageId: e.target.value }))}
                className="mt-1 block w-full rounded-xl border border-gray-300 px-3 py-2 text-sm text-gray-900"
              >
                <option value="" disabled>
                  Escolha a etapa
                </option>
                {data.stages.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <ul className="list-disc space-y-1 pl-5 text-xs text-gray-500">
              <li>A Meta recebe três avisos: chegou pelo anúncio, entrou em {stageName} e fez a primeira compra, com o valor.</li>
              <li>Cada aviso vai uma vez por pessoa. Renovação e quem já era paciente ficam de fora.</li>
              <li>Etapa e pagamento esperam 10 minutos, para dar tempo de corrigir um engano.</li>
              <li>Nome, telefone, objetivo e conversa não são enviados.</li>
            </ul>
          </div>

          <h3 className="mb-2 text-sm font-semibold text-gray-900">Resultado por anúncio</h3>
          {data.ads.length === 0 ? (
            <p className="mb-6 text-sm text-gray-500">Ninguém chegou por anúncio de WhatsApp ainda.</p>
          ) : (
            <div className="mb-6 overflow-x-auto rounded-2xl border border-gray-200 bg-white shadow-sm">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-gray-500">
                  <tr>
                    <th className="px-4 py-2 font-medium">Anúncio</th>
                    <th className="px-4 py-2 font-medium">Pessoas</th>
                    <th className="px-4 py-2 font-medium">Qualificadas</th>
                    <th className="px-4 py-2 font-medium">Compraram</th>
                    <th className="px-4 py-2 font-medium">Valor</th>
                  </tr>
                </thead>
                <tbody>
                  {data.ads.map((ad) => (
                    <tr key={ad.adId ?? "sem-id"} className="border-t border-gray-100">
                      <td className="px-4 py-2">
                        {ad.headline ?? "Anúncio sem título"}
                        {ad.adId && <span className="block text-xs text-gray-400">{ad.adId}</span>}
                      </td>
                      <td className="px-4 py-2">{ad.people}</td>
                      <td className="px-4 py-2">{ad.qualified}</td>
                      <td className="px-4 py-2">{ad.buyers}</td>
                      <td className="px-4 py-2">{money.format(ad.revenue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {data.events.length > 0 && (
            <>
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-sm font-semibold text-gray-900">Últimos avisos</h3>
                {data.enabled && data.events.some((e) => e.status === "FAILED") && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => run(() => api.post("/ad-events/retry"))}
                    className="text-xs font-medium text-brand-dark hover:underline disabled:opacity-50"
                  >
                    Tentar de novo os que falharam
                  </button>
                )}
              </div>
              <ul className="divide-y divide-gray-100 rounded-2xl border border-gray-200 bg-white shadow-sm">
                {data.events.map((e) => (
                  <li key={e.id} className="px-4 py-2 text-sm">
                    <div className="flex flex-wrap justify-between gap-x-3">
                      <span>
                        {e.contactName} · {AD_EVENT_LABELS[e.eventName]}
                        {e.value != null && ` · ${money.format(e.value)}`}
                      </span>
                      <span className={`text-xs ${STATUS[e.status].className}`}>
                        {STATUS[e.status].label} · {dateTime.format(new Date(e.eventTime))}
                      </span>
                    </div>
                    {e.error && <p className="text-xs text-red-600">{e.error}</p>}
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}
