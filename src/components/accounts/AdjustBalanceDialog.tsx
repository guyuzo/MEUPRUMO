import { useState } from 'react'
import { MoneyInput } from '@/components/shared/MoneyInput'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Label } from '@/components/ui/input'
import { useAccountMutations, type AccountWithBalance } from '@/hooks/useAccounts'
import { formatCents } from '@/lib/money'
import { cn } from '@/lib/utils'

/** Acertar o saldo da conta com o valor real que o banco mostra hoje. */
export function AdjustBalanceDialog({ account, onClose }: { account: AccountWithBalance; onClose: () => void }) {
  const { adjustBalance } = useAccountMutations()
  const [real, setReal] = useState<number | null>(null)
  const difference = real == null ? null : real - account.balance

  const submit = async () => {
    if (real == null || difference === 0) return
    await adjustBalance.mutateAsync({ account, realBalance: real })
    onClose()
  }

  return (
    <Dialog open onClose={onClose} title="Ajustar saldo" description={account.name}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <div className="flex items-baseline justify-between rounded-lg bg-muted px-3 py-2 text-sm">
          <span className="text-muted-foreground">Saldo no app</span>
          <span className={cn('font-semibold tabular-nums', account.balance < 0 && 'text-expense')}>{formatCents(account.balance)}</span>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="adjust-real">Saldo real no banco hoje</Label>
          <MoneyInput id="adjust-real" allowNegative autoFocus value={real} onChange={setReal} />
          <p className="text-xs text-muted-foreground">Digite "-" para saldo negativo.</p>
        </div>

        {difference != null && difference !== 0 && (
          <p className="text-sm">
            O saldo vai {difference < 0 ? 'diminuir' : 'aumentar'}{' '}
            <span className={cn('font-semibold tabular-nums', difference < 0 ? 'text-expense' : 'text-income')}>
              {formatCents(Math.abs(difference))}
            </span>
            . O ajuste não conta como despesa nem como ganho.
          </p>
        )}
        {difference === 0 && <p className="text-sm text-muted-foreground">O saldo já está igual ao do banco.</p>}

        <p className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-muted-foreground">
          Se a diferença é uma fatura de cartão que você pagou, prefira registrar em Cartões › Pagar fatura: assim o saldo baixa e a
          fatura deixa de aparecer como em aberto. Só o ajuste não marca a fatura como paga.
        </p>

        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button type="submit" disabled={real == null || difference === 0 || adjustBalance.isPending}>
            Ajustar saldo
          </Button>
        </div>
      </form>
    </Dialog>
  )
}
