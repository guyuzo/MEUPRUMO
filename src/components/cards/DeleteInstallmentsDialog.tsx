import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog } from '@/components/ui/dialog'
import { useCardMutations } from '@/hooks/useCards'
import type { PlanView } from '@/hooks/useInstallmentViews'
import { useTransactionMutations } from '@/hooks/useTransactions'
import { currentMonthKey, formatMonthTitle } from '@/lib/dates'
import { formatCents } from '@/lib/money'

/** Apagar um parcelamento: todas as parcelas ou só as marcadas. */
export function DeleteInstallmentsDialog({ view, onClose }: { view: PlanView; onClose: () => void }) {
  const { plan, card, detected } = view
  const { deletePlan } = useCardMutations()
  const { deleteMany } = useTransactionMutations()
  const parts = [...plan.parts].sort(
    (a, b) => a.competence_month.localeCompare(b.competence_month) || (a.installment_number ?? 0) - (b.installment_number ?? 0),
  )
  const month = currentMonthKey()
  const upcoming = parts.filter((p) => p.competence_month >= month)
  const [selected, setSelected] = useState(() => new Set(parts.map((p) => p.id)))
  const chosen = parts.filter((p) => selected.has(p.id))
  const all = chosen.length === parts.length
  const pending = deletePlan.isPending || deleteMany.isPending

  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })

  const confirm = () => {
    if (all && !detected) deletePlan.mutate(plan.id, { onSuccess: onClose })
    else deleteMany.mutate(chosen.map((p) => p.id), { onSuccess: onClose })
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title="Apagar parcelamento?"
      description={`${plan.description} · ${card?.name ?? 'Cartão'}. As parcelas marcadas saem das faturas e não dá para desfazer.`}
    >
      <div className="space-y-4">
        {upcoming.length > 0 && upcoming.length < parts.length && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => setSelected(new Set(parts.map((p) => p.id)))}>
              Todas ({parts.length})
            </Button>
            <Button size="sm" variant="outline" onClick={() => setSelected(new Set(upcoming.map((p) => p.id)))}>
              Só deste mês em diante ({upcoming.length})
            </Button>
          </div>
        )}
        <ul className="max-h-72 divide-y divide-border overflow-y-auto rounded-lg border border-border">
          {parts.map((p) => (
            <li key={p.id}>
              <label className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm">
                <Checkbox checked={selected.has(p.id)} onChange={() => toggle(p.id)} />
                <span className="min-w-0 flex-1">
                  {p.installment_number}/{plan.installments}
                  <span className="text-muted-foreground"> · fatura de {formatMonthTitle(p.competence_month).toLowerCase()}</span>
                </span>
                <span className="shrink-0 tabular-nums">{formatCents(p.amount)}</span>
              </label>
            </li>
          ))}
        </ul>
        {detected && chosen.length > 0 && !all && (
          <p className="text-xs text-muted-foreground">
            Enquanto sobrar alguma parcela, esta compra continua aparecendo aqui, porque é reconhecida pelo “3/12” na descrição.
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="destructive" onClick={confirm} disabled={chosen.length === 0 || pending}>
            Apagar {chosen.length} parcela{chosen.length === 1 ? '' : 's'} ({formatCents(chosen.reduce((s, p) => s + p.amount, 0))})
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
