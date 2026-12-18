import { format, parseISO } from 'date-fns'
import { Copy, KeyRound, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Field } from '@/components/shared/layout'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { ConfirmDialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { MCP_URL, useApiKeyMutations, useApiKeys, type ApiKey } from '@/hooks/useApiKeys'

/** Configurações: ligar um assistente (Muse etc.) que lança despesas e ganhos por conversa. */
export function AssistantsSection() {
  const keys = useApiKeys().data ?? []
  const { createKey, revokeKey } = useApiKeyMutations()
  const [name, setName] = useState('Muse')
  const [token, setToken] = useState<string | null>(null)
  const [revoking, setRevoking] = useState<ApiKey | null>(null)

  return (
    <Card className="space-y-4">
      <div>
        <h2 className="font-semibold">Assistentes</h2>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Lance despesas e ganhos conversando com um assistente que aceite MCP, como o Muse. Ele vê os nomes das contas, cartões, categorias e
          pessoas, e lançamentos parecidos ao que você pedir. Só consegue apagar o que ele mesmo lançou.
        </p>
      </div>

      {keys.length > 0 && (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {keys.map((k) => (
            <li key={k.id} className="flex items-center gap-3 px-3 py-2">
              <KeyRound className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">
                  {k.name} <span className="font-normal text-muted-foreground">· final {k.token_hint}</span>
                </p>
                <p className="text-xs text-muted-foreground">
                  {k.last_used_at ? `Usada por último em ${format(parseISO(k.last_used_at), "dd/MM 'às' HH:mm")}` : 'Ainda não usada'}
                </p>
              </div>
              <Button variant="ghost" size="icon" aria-label={`Cancelar chave ${k.name}`} title="Cancelar chave" onClick={() => setRevoking(k)}>
                <Trash2 />
              </Button>
            </li>
          ))}
        </ul>
      )}

      {token ? (
        <div className="space-y-3 rounded-lg bg-amber-500/10 p-3 ring-1 ring-amber-500/30">
          <p className="text-sm">
            <span className="font-medium">Copie a chave agora: ela não aparece de novo.</span> Cole só no campo de chave de API do assistente, nunca
            na conversa. Quem tiver a chave consegue lançar na sua casa.
          </p>
          <CopyField id="mcp-url" label="Endereço (MCP)" value={MCP_URL} />
          <CopyField id="mcp-token" label="Chave de API (Bearer)" value={token} />
          <Button variant="outline" size="sm" onClick={() => setToken(null)}>
            Já copiei
          </Button>
        </div>
      ) : (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (name.trim()) createKey.mutate(name.trim(), { onSuccess: setToken })
          }}
        >
          <Field label="Nome do assistente" htmlFor="assistant-name">
            <Input id="assistant-name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Button type="submit" variant="outline" disabled={!name.trim() || createKey.isPending}>
            <KeyRound /> Gerar chave
          </Button>
        </form>
      )}

      <ConfirmDialog
        open={Boolean(revoking)}
        onClose={() => setRevoking(null)}
        pending={revokeKey.isPending}
        onConfirm={() => revoking && revokeKey.mutate(revoking.id, { onSuccess: () => setRevoking(null) })}
        title="Cancelar esta chave?"
        description={`"${revoking?.name}" para de lançar na hora. O que já foi lançado continua no app.`}
        confirmLabel="Cancelar chave"
      />
    </Card>
  )
}

function CopyField({ id, label, value }: { id: string; label: string; value: string }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      toast.success('Copiado.')
    } catch {
      toast.error('Não consegui copiar. Selecione o texto e copie.')
    }
  }
  return (
    <Field label={label} htmlFor={id}>
      <div className="flex gap-2">
        <Input id={id} readOnly value={value} onFocus={(e) => e.target.select()} className="font-mono text-xs" />
        <Button type="button" variant="outline" size="icon" aria-label={`Copiar ${label}`} onClick={copy} className="shrink-0">
          <Copy />
        </Button>
      </div>
    </Field>
  )
}
