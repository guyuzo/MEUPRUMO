import { differenceInCalendarDays, parseISO } from 'date-fns'
import { parseInstallment } from '@/lib/finance/installments'
import { amountsClose } from '@/lib/import/parcels'
import { normalizeDescription } from '@/lib/import/statement'

// Possíveis duplicados na importação de fatura: mesmo valor de um gasto que já está no cartão
// (lançado à mão, com outro nome), parcelamento com o mesmo nome ou valor, ou linha repetida no arquivo. Não decide sozinho:
// a tela pergunta à pessoa se é o mesmo gasto.

/** Dias de folga entre a data lançada à mão e a data que o banco mostra. */
export const SIMILAR_WINDOW_DAYS = 3

export interface FileLine {
  id: string
  date: string
  description: string
  /** Em centavos; negativo = estorno/crédito. */
  amount: number
  /** Só compras e estornos são comparados. */
  comparable: boolean
}

export interface ExistingTx {
  id: string
  date: string
  description: string
  /** Em centavos; negativo = estorno. */
  amount: number
  /** Parcela de um parcelamento criado no app: não dá para trocar uma parcela solta. */
  inPlan: boolean
  /** Parcela que já está nesta fatura (parcelamento do app, prevista ou lançada): compara nome ou valor, em qualquer data. */
  installment?: boolean
  /** Parcela prevista a partir de uma fatura anterior (as seguintes também já estão lançadas). */
  projected?: boolean
}

/** O que bateu: só o nome, só o valor ou os dois. */
export type MatchedBy = 'name' | 'amount' | 'both'

export type Similar =
  | { source: 'existing'; tx: ExistingTx; by: MatchedBy }
  | { source: 'file'; lineId: string }

/** Diferença de arredondamento entre parcelas com nomes diferentes (em centavos). */
const ROUNDING_CENTS = 5

/** Compara uma linha com um gasto existente; null = não são parecidos. Nota maior = par melhor. */
function compare(line: FileLine, tx: ExistingTx): { by: MatchedBy; score: number; gap: number } | null {
  if (line.amount < 0 !== tx.amount < 0) return null
  const lineParcel = parseInstallment(line.description)
  const txParcel = parseInstallment(tx.description)
  const lineName = normalizeDescription(line.description)
  const sameName = lineName !== '' && lineName === normalizeDescription(tx.description)
  const sameNumber = Boolean(lineParcel && txParcel && lineParcel.current === txParcel.current && lineParcel.total === txParcel.total)
  const gap = Math.abs(differenceInCalendarDays(parseISO(tx.date), parseISO(line.date)))

  let sameAmount: boolean
  if (tx.installment) {
    // Parcelamento desta fatura: basta o nome ou o valor, em qualquer data.
    sameAmount = sameName ? amountsClose(tx.amount, line.amount) : Math.abs(tx.amount - line.amount) <= ROUNDING_CENTS
    // Só o valor igual, em compras de 5x e de 10x: são compras diferentes.
    if (!sameName && lineParcel && txParcel && lineParcel.total !== txParcel.total) return null
    if (!sameName && !sameAmount) return null
  } else {
    // Parcelas diferentes da mesma compra (3/10 x 4/10) têm o mesmo valor, mas não são duplicadas.
    if (lineParcel && txParcel && !sameNumber) return null
    sameAmount = tx.amount === line.amount
    if (!sameAmount || gap > SIMILAR_WINDOW_DAYS) return null
  }
  return {
    by: sameName && sameAmount ? 'both' : sameName ? 'name' : 'amount',
    score: (sameName ? 4 : 0) + (sameAmount ? 3 : 0) + (sameNumber ? 2 : 0) + (lineParcel && txParcel ? 1 : 0),
    gap,
  }
}

/**
 * Para cada linha (que ainda não foi reconhecida como já lançada), procura:
 * - um parcelamento desta fatura com o mesmo nome ou valor;
 * - um gasto do cartão com o mesmo valor em até SIMILAR_WINDOW_DAYS dias;
 * - uma linha igual (data, valor e nome) antes no arquivo.
 * Cada gasto existente só serve de par para uma linha: a mais parecida (empate: data mais próxima).
 */
export function findSimilar(lines: FileLine[], existing: ExistingTx[], skip: Set<string>): Map<string, Similar> {
  const result = new Map<string, Similar>()
  const candidates = lines.filter((line) => line.comparable && !skip.has(line.id))

  const pairs = candidates.flatMap((line) =>
    existing.flatMap((tx) => {
      const match = compare(line, tx)
      return match ? [{ line, tx, ...match }] : []
    }),
  )
  pairs.sort((a, b) => b.score - a.score || a.gap - b.gap)
  const used = new Set<string>()
  for (const { line, tx, by } of pairs) {
    if (result.has(line.id) || used.has(tx.id)) continue
    used.add(tx.id)
    result.set(line.id, { source: 'existing', tx, by })
  }

  // Repetida no próprio arquivo.
  const seenInFile = new Map<string, string>()
  for (const line of candidates) {
    const fileKey = `${line.date}|${line.amount}|${normalizeDescription(line.description)}|${parseInstallment(line.description)?.current ?? ''}`
    const first = seenInFile.get(fileKey)
    if (!first) seenInFile.set(fileKey, line.id)
    else if (!result.has(line.id)) result.set(line.id, { source: 'file', lineId: first })
  }
  return result
}
