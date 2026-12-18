import { parseInstallment } from '@/lib/finance/installments'
import { amountsClose } from '@/lib/import/parcels'
import { normalizeDescription } from '@/lib/import/statement'

// A fatura foi importada no cartão certo? Os parcelamentos que continuam de um mês para o outro
// dizem de qual cartão ela é (o app só procura repetidos dentro do cartão escolhido).

export interface CardParcel {
  card_id: string
  description: string
  amount: number
  /** Mês da fatura (yyyy-MM-01). */
  competence_month: string
}

const monthIndex = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7))

/** Outro cartão que combina claramente melhor com os parcelamentos do arquivo, ou null. */
export function guessOtherCard(
  lines: { description: string; amount: number }[],
  parcels: CardParcel[],
  reference: string,
  chosenCardId: string,
): { cardId: string; matches: number } | null {
  const known = parcels.flatMap((p) => {
    const info = parseInstallment(p.description)
    if (!info) return []
    // Número que essa compra teria na fatura importada (3/10 em nov → 4/10 em dez).
    const expected = info.current + monthIndex(reference) - monthIndex(p.competence_month)
    return [{ ...p, name: normalizeDescription(p.description), total: info.total, expected }]
  })
  const matches = new Map<string, number>()
  for (const line of lines) {
    const info = parseInstallment(line.description)
    if (!info) continue
    const name = normalizeDescription(line.description)
    const cards = new Set(
      known
        .filter((p) => p.total === info.total && p.expected === info.current && p.name === name && amountsClose(p.amount, line.amount))
        .map((p) => p.card_id),
    )
    for (const id of cards) matches.set(id, (matches.get(id) ?? 0) + 1)
  }
  const chosen = matches.get(chosenCardId) ?? 0
  const [best] = [...matches.entries()].filter(([id]) => id !== chosenCardId).sort((a, b) => b[1] - a[1])
  return best && best[1] >= 2 && best[1] > chosen ? { cardId: best[0], matches: best[1] } : null
}
