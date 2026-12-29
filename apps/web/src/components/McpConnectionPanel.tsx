import { FormEvent, useEffect, useState } from "react";
import { api } from "../lib/api";

interface McpKey {
  id: string;
  name: string;
  keyHint: string;
  canWrite: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

const guides = [
  {
    name: "Claude",
    steps: [
      "Abra Configurações → Conectores → Adicionar conector personalizado.",
      "Cole o link do MCP e conecte.",
      "Na tela do CRM que abrir, cole a chave e clique em Autorizar.",
    ],
  },
  {
    name: "ChatGPT",
    steps: [
      "Nas configurações, procure a opção de criar um servidor MCP personalizado (pode exigir o modo desenvolvedor, conforme o plano).",
      "Cole o link do MCP e escolha autenticação OAuth.",
      "Na tela do CRM que abrir, cole a chave e clique em Autorizar.",
    ],
  },
  {
    name: "Muse",
    steps: [
      "Procure Conectores → conector personalizado. Se não aparecer, peça no chat para criar um conector MCP com OAuth.",
      "Informe só o link do MCP. Não cole a chave na conversa.",
      "Na tela do CRM que abrir, cole a chave e clique em Autorizar.",
    ],
  },
];

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard blocked by the browser — the text is selectable, so it can be copied by hand.
    }
  }

  return (
    <div>
      <p className="mb-1 text-xs text-gray-500">{label}</p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 select-all break-all rounded-xl border border-gray-200 bg-white px-3 py-2 text-xs">{value}</code>
        <button
          type="button"
          onClick={copy}
          className="shrink-0 rounded-xl bg-brand-dark px-3 py-2 text-xs font-medium text-white hover:opacity-90"
        >
          {copied ? "Copiado!" : "Copiar"}
        </button>
      </div>
    </div>
  );
}

export function McpConnectionPanel() {
  const [url, setUrl] = useState("");
  const [keys, setKeys] = useState<McpKey[]>([]);
  const [name, setName] = useState("");
  const [canWrite, setCanWrite] = useState(true);
  const [newKey, setNewKey] = useState<{ name: string; key: string } | null>(null);
  const [confirmRevokeFor, setConfirmRevokeFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    try {
      const res = await api.get("/mcp-keys");
      setUrl(res.data.url);
      setKeys(res.data.keys);
    } catch {
      setError("Não foi possível carregar as chaves. Atualize a página e tente de novo.");
    }
  }

  useEffect(() => {
    refresh();
  }, []);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.post("/mcp-keys", { name: name.trim(), canWrite });
      setNewKey({ name: res.data.name, key: res.data.key });
      setName("");
      await refresh();
    } catch {
      setError("Não foi possível gerar a chave. Tente de novo.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(id: string) {
    setError(null);
    try {
      await api.delete(`/mcp-keys/${id}`);
      setConfirmRevokeFor(null);
      await refresh();
    } catch {
      setError("Não foi possível revogar a chave. Ela continua ativa — tente de novo.");
    }
  }

  return (
    <div className="max-w-3xl">
      <h2 className="mb-1 text-base font-semibold text-gray-900">Conexão MCP / API</h2>
      <p className="mb-6 text-sm text-gray-500">
        Conecte o Claude, o ChatGPT ou o Muse aos dados deste CRM: contatos, conversas, funil, pagamentos, campanhas e todo
        o resto. Senhas e tokens de integração nunca são expostos.
      </p>

      {error && (
        <p role="alert" className="mb-4 text-sm text-red-600">
          {error}
        </p>
      )}

      {url && (
        <div className="mb-6 rounded-2xl border border-gray-200 bg-white p-4 shadow-sm">
          <CopyField label="Link do MCP (o mesmo para todas as IAs)" value={url} />
        </div>
      )}

      <form onSubmit={handleCreate} className="mb-6 rounded-2xl border border-gray-200 bg-white p-4 shadow-sm">
        <label htmlFor="mcp-key-name" className="mb-1 block text-sm font-medium text-gray-900">
          Nova chave de acesso
        </label>
        <p className="mb-3 text-xs text-gray-500">Crie uma chave para cada IA. Assim você pode cortar o acesso de uma sem afetar as outras.</p>
        <input
          id="mcp-key-name"
          value={name}
          maxLength={60}
          onChange={(e) => setName(e.target.value)}
          placeholder="Nome (ex: Claude, ChatGPT, Muse)"
          className="mb-3 w-full rounded-xl border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none"
        />
        <fieldset className="mb-3 space-y-2 text-sm">
          <legend className="sr-only">Permissão</legend>
          <label className="flex items-start gap-2">
            <input type="radio" name="mcp-permission" className="mt-1" checked={canWrite} onChange={() => setCanWrite(true)} />
            <span>
              Ler e alterar
              <span className="block text-xs text-gray-500">
                Lê tudo e também cria e edita contatos, notas e abas, move etapas do Kanban e registra pagamentos. Também
                envia WhatsApp: a IA é instruída a mostrar cada mensagem e esperar seu ok antes. Não apaga contatos.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input type="radio" name="mcp-permission" className="mt-1" checked={!canWrite} onChange={() => setCanWrite(false)} />
            <span>
              Só leitura
              <span className="block text-xs text-gray-500">Consulta tudo, não altera nada.</span>
            </span>
          </label>
        </fieldset>
        <button
          type="submit"
          disabled={busy || !name.trim()}
          className="rounded-xl bg-brand-dark px-4 py-2 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
        >
          Gerar chave
        </button>
      </form>

      {newKey && (
        <div className="mb-6 rounded-2xl border border-brand bg-brand/5 p-4">
          <p className="mb-1 text-sm font-medium text-brand-dark">Chave “{newKey.name}” criada</p>
          <p className="mb-3 text-xs text-gray-600">
            Copie agora: ela não aparece de novo. Quem tiver esta chave acessa os dados das suas pacientes, então trate como
            uma senha.
          </p>
          <CopyField label="Chave de acesso" value={newKey.key} />
          <button type="button" onClick={() => setNewKey(null)} className="mt-3 text-xs font-medium text-gray-500 hover:underline">
            Já copiei, fechar
          </button>
        </div>
      )}

      <h3 className="mb-2 text-sm font-semibold text-gray-900">Chaves ativas</h3>
      <div className="mb-6 space-y-2">
        {keys.length === 0 && <p className="text-sm text-gray-500">Nenhuma chave ativa.</p>}
        {keys.map((key) => (
          <div
            key={key.id}
            className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-gray-200 bg-white p-4 shadow-sm"
          >
            <div className="min-w-0">
              <p className="break-words text-sm font-medium">
                {key.name} <span className="font-mono text-xs text-gray-500">…{key.keyHint}</span>
                <span className="ml-2 rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700">
                  {key.canWrite ? "Ler e alterar" : "Só leitura"}
                </span>
              </p>
              <p className="text-xs text-gray-500">
                Criada em {new Date(key.createdAt).toLocaleDateString("pt-BR")} ·{" "}
                {key.lastUsedAt ? `último uso em ${new Date(key.lastUsedAt).toLocaleString("pt-BR")}` : "ainda não usada"}
              </p>
            </div>
            {confirmRevokeFor === key.id ? (
              <span className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-gray-500">A IA perde o acesso na hora.</span>
                <button type="button" onClick={() => handleRevoke(key.id)} className="font-medium text-red-600 hover:underline">
                  Confirmar
                </button>
                <button type="button" onClick={() => setConfirmRevokeFor(null)} className="text-gray-500 hover:underline">
                  Cancelar
                </button>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmRevokeFor(key.id)}
                className="text-xs font-medium text-red-600 hover:underline"
              >
                Revogar
              </button>
            )}
          </div>
        ))}
      </div>

      <h3 className="mb-2 text-sm font-semibold text-gray-900">Como conectar</h3>
      <div className="grid gap-3 md:grid-cols-3">
        {guides.map((guide) => (
          <div key={guide.name} className="rounded-2xl border border-gray-200 bg-white p-4 shadow-sm">
            <p className="mb-2 text-sm font-medium">{guide.name}</p>
            <ol className="list-decimal space-y-1.5 pl-4 text-xs text-gray-600">
              {guide.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
        ))}
      </div>
      <p className="mt-3 text-xs text-gray-500">
        Para programas que aceitam chave direta, use o cabeçalho{" "}
        <code className="rounded bg-white px-1">Authorization: Bearer SUA_CHAVE</code>.
      </p>
    </div>
  );
}
