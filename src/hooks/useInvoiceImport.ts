import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { addDays, format, parseISO } from 'date-fns'
import { toast } from 'sonner'
import { useHousehold } from '@/hooks/useHousehold'
import { shiftMonth } from '@/lib/dates'
import { parseInstallment } from '@/lib/finance/installments'
import type { CardParcel } from '@/lib/import/cardGuess'
import { buildParcelIndex, findParcel } from '@/lib/import/parcels'
import { SIMILAR_WINDOW_DAYS } from '@/lib/import/similar'
import { normalizeDescription } from '@/lib/import/statement'
import { supabase } from '@/lib/supabase'

export interface ImportBatch {
  id: string
  card_id: string
  reference_month: string
  file_name: string
  rows_count: number
  total: number
  created_at: string
}

/**
 * Sugestão de categoria pelo histórico: a última categoria usada para a mesma descrição
 * (normalizada, sem número de parcela).
 */
export function useCategorySuggestions(enabled: boolean) {
  const householdId = useHousehold().current.household.id
  return useQuery({
    queryKey: ['transactions', householdId, 'category-suggestions'],
    enabled,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('transactions')
        .select('description, category_id, subcategory_id')
        .eq('household_id', householdId)
        .not('category_id', 'is', null)
        .order('created_at', { ascending: false })
        .limit(2000)
      if (error) throw error
      const map = new Map<string, { category_id: string; subcategory_id: string | null }>()
      for (const row of data) {
        const key = normalizeDescription(row.description)
        if (key && !map.has(key)) map.set(key, { category_id: row.category_id!, subcategory_id: row.subcategory_id })
      }
      return map
    },
  })
}

/** Prefixo do external_id das parcelas futuras criadas a partir de uma fatura importada. */
export const PROJECTED_PREFIX = 'proj:'

export const isProjected = (externalId: string | null | undefined) => Boolean(externalId?.startsWith(PROJECTED_PREFIX))

const shiftDay = (date: string, days: number) => format(addDays(parseISO(date), days), 'yyyy-MM-dd')

const TX_FIELDS =
  'id, occurred_on, amount, description, external_id, kind, installment_plan_id, category_id, subcategory_id, household_member_id, invoice_month, competence_month'

/**
 * O que já está no cartão para comparar com o arquivo da fatura `reference`:
 * - lançamentos do período do arquivo (com folga de dias): duplicados e "mesmo valor";
 * - parcelas previstas desta fatura em diante (a data delas não serve: cada banco data as parcelas de um jeito);
 * - parcelamentos desta fatura, para perguntar se a linha é a mesma compra.
 */
export async function fetchExistingKeys(cardId: string, from: string, to: string, reference: string) {
  const [periodRes, projectedRes, nearbyRes] = await Promise.all([
    supabase
      .from('transactions')
      .select(TX_FIELDS)
      .eq('card_id', cardId)
      .in('kind', ['card_purchase', 'card_refund'])
      .gte('occurred_on', shiftDay(from, -SIMILAR_WINDOW_DAYS))
      .lte('occurred_on', shiftDay(to, SIMILAR_WINDOW_DAYS)),
    supabase
      .from('transactions')
      .select(TX_FIELDS)
      .eq('card_id', cardId)
      .like('external_id', `${PROJECTED_PREFIX}%`)
      .gte('invoice_month', reference),
    // Um mês de folga: o parcelamento do app pode ter começado uma fatura antes ou depois da do banco.
    supabase
      .from('transactions')
      .select(TX_FIELDS)
      .eq('card_id', cardId)
      .eq('kind', 'card_purchase')
      .gte('competence_month', shiftMonth(reference, -1))
      .lte('competence_month', shiftMonth(reference, 1)),
  ])
  if (periodRes.error) throw periodRes.error
  if (projectedRes.error) throw projectedRes.error
  if (nearbyRes.error) throw nearbyRes.error
  // Parcelamento criado no app nunca é descartado sozinho como duplicado: a tela pergunta.
  const period = periodRes.data.filter((t) => !isProjected(t.external_id) && !t.installment_plan_id)
  const projected = projectedRes.data

  // De cada parcelamento do app, a parcela desta fatura (ou a vizinha, se não houver nesta).
  const planParcels = new Map<string, (typeof projected)[number]>()
  for (const t of nearbyRes.data) {
    if (!t.installment_plan_id) continue
    if (!planParcels.has(t.installment_plan_id) || t.competence_month === reference) planParcels.set(t.installment_plan_id, t)
  }
  const installments = [
    ...planParcels.values(),
    ...nearbyRes.data.filter((t) => !t.installment_plan_id && t.competence_month === reference && (isProjected(t.external_id) || parseInstallment(t.description))),
  ]
  const installmentIds = new Set(installments.map((t) => t.id))

  const toRow = (t: (typeof projected)[number]) => ({
    id: t.id,
    external_id: t.external_id as string | null,
    installment: installmentIds.has(t.id),
    date: t.occurred_on,
    description: t.description,
    amount: t.kind === 'card_refund' ? -t.amount : t.amount,
    inPlan: Boolean(t.installment_plan_id),
    projected: isProjected(t.external_id),
    category_id: t.category_id as string | null,
    subcategory_id: t.subcategory_id as string | null,
    household_member_id: t.household_member_id as string | null,
  })
  // Candidatos à pergunta "é o mesmo?": os gastos do período e os parcelamentos desta fatura.
  const rows = [...period.filter((t) => !installmentIds.has(t.id)), ...installments].map(toRow)
  // Parcelas já no app: as previstas são trocadas pela real; as reais são duplicadas.
  const parcels = buildParcelIndex(
    [...period, ...projected]
      .filter((t) => t.kind === 'card_purchase')
      .map((t) => ({ id: t.id, description: t.description, amount: t.amount, projected: isProjected(t.external_id), invoiceMonth: t.invoice_month })),
  )
  return {
    keys: new Set(period.map((t) => duplicateKey(t.occurred_on, t.kind === 'card_refund' ? -t.amount : t.amount, t.description))),
    externalIds: new Set(period.map((t) => t.external_id).filter(Boolean) as string[]),
    parcels,
    rows,
  }
}

/** Parcelas da fatura importada e da anterior em todos os cartões (para conferir se o cartão escolhido é o certo). */
export async function fetchCardParcels(householdId: string, reference: string): Promise<CardParcel[]> {
  const { data, error } = await supabase
    .from('transactions')
    .select('card_id, description, amount, competence_month')
    .eq('household_id', householdId)
    .eq('kind', 'card_purchase')
    .not('card_id', 'is', null)
    .gte('competence_month', shiftMonth(reference, -1))
    .lte('competence_month', reference)
    .or('description.like.%/%,description.ilike.%parc%,description.ilike.% de %')
  if (error) throw error
  return data as CardParcel[]
}

/**
 * Compras importadas que mudaram de cartão: as parcelas futuras previstas a partir delas vão junto.
 * A que já existir no cartão de destino é apagada em vez de mudar, para não ficar repetida; e a
 * prevista do destino sai quando a parcela real chega.
 */
export async function moveProjectedParcels(moved: { id: string; card_id: string | null; external_id: string | null }[], cardId: string) {
  const changed = moved.filter((t) => t.card_id && t.card_id !== cardId && t.external_id && !isProjected(t.external_id))
  if (changed.length === 0) return
  const oldCards = [...new Set(changed.map((t) => t.card_id!))]
  const [futureRes, targetRes, realRes] = await Promise.all([
    supabase.from('transactions').select(`${TX_FIELDS}, card_id`).in('card_id', oldCards).like('external_id', `${PROJECTED_PREFIX}%`),
    supabase
      .from('transactions')
      .select(TX_FIELDS)
      .eq('card_id', cardId)
      .eq('kind', 'card_purchase')
      .or(`external_id.like."${PROJECTED_PREFIX}%",installment_plan_id.not.is.null`),
    supabase.from('transactions').select(TX_FIELDS).in('id', changed.map((t) => t.id)),
  ])
  for (const res of [futureRes, targetRes, realRes]) if (res.error) throw res.error
  const origins = new Set(changed.map((t) => `${t.card_id}|${t.external_id}`))
  const future = futureRes.data!.filter((t) => origins.has(`${t.card_id}|${t.external_id!.slice(PROJECTED_PREFIX.length).replace(/:\d+$/, '')}`))
  const target = buildParcelIndex(
    targetRes.data!.map((t) => ({
      id: t.id,
      description: t.description,
      amount: t.amount,
      projected: isProjected(t.external_id),
      invoiceMonth: t.competence_month,
    })),
  )
  const replaced = realRes.data!.flatMap((t) => {
    const found = t.kind === 'card_purchase' ? findParcel(target, t.description, t.amount, t.competence_month) : undefined
    return found?.projected ? [found.id] : []
  })
  const repeated = future.filter((t) => findParcel(target, t.description, t.amount))
  const toDelete = [...new Set([...replaced, ...repeated.map((t) => t.id)])]
  const toMove = future.filter((t) => !repeated.includes(t)).map((t) => t.id)
  if (toMove.length > 0) {
    const { error } = await supabase.from('transactions').update({ card_id: cardId }).in('id', toMove)
    if (error) throw error
  }
  if (toDelete.length > 0) {
    const { error } = await supabase.from('transactions').delete().in('id', toDelete)
    if (error) throw error
  }
}

export type ExistingKeys = Awaited<ReturnType<typeof fetchExistingKeys>>

/**
 * Chave para achar lançamento repetido. Inclui o número da parcela: na fatura, a parcela 3/10 vem
 * com a mesma data de compra e o mesmo valor da 2/10 do mês anterior, e não é duplicada.
 */
export function duplicateKey(date: string, amount: number, description: string) {
  const parcel = parseInstallment(description)
  return `${date}|${amount}|${normalizeDescription(description)}|${parcel ? `${parcel.current}/${parcel.total}` : ''}`
}

export interface ImportRow {
  kind: 'card_purchase' | 'card_refund'
  occurred_on: string
  description: string
  amount: number
  external_id: string
  category_id: string | null
  subcategory_id: string | null
  household_member_id: string | null
  /** Fatura em que entra (parcelas futuras); sem isso, a fatura que está sendo importada. */
  invoice_month?: string
  /** Lançamento que esta linha substitui: parcela prevista ou gasto lançado à mão que a pessoa disse ser o mesmo. */
  replaces?: string
}

export function useImportBatches(cardId: string | undefined) {
  const householdId = useHousehold().current.household.id
  return useQuery({
    queryKey: ['import_batches', householdId, cardId],
    enabled: Boolean(cardId),
    queryFn: async (): Promise<ImportBatch[]> => {
      const { data, error } = await supabase
        .from('import_batches')
        .select('id, card_id, reference_month, file_name, rows_count, total, created_at')
        .eq('card_id', cardId!)
        .order('created_at', { ascending: false })
      if (error) throw error
      return data as ImportBatch[]
    },
  })
}

export function useInvoiceImportMutations() {
  const queryClient = useQueryClient()
  const householdId = useHousehold().current.household.id
  const refresh = () => {
    for (const key of ['transactions', 'invoices', 'import_batches', 'cards']) {
      queryClient.invalidateQueries({ queryKey: [key, householdId] })
    }
  }

  const importStatement = useMutation({
    mutationFn: async (input: { cardId: string; referenceMonth: string; fileName: string; rows: ImportRow[] }) => {
      const { data, error } = await supabase.rpc('import_card_statement', {
        p_card_id: input.cardId,
        p_reference_month: input.referenceMonth,
        p_file_name: input.fileName,
        p_rows: input.rows,
      })
      if (error) throw error
      return data as { batch_id: string | null; inserted: number; skipped: number; total: number; projected?: number }
    },
    onSuccess: (result) => {
      refresh()
      const projected = result.projected
        ? ` ${result.projected} parcela${result.projected === 1 ? '' : 's'} futura${result.projected === 1 ? '' : 's'} lançada${result.projected === 1 ? '' : 's'} nas próximas faturas.`
        : ''
      toast.success(
        result.inserted === 0
          ? `Nada novo: esses lançamentos já tinham sido importados.${projected}`
          : `${result.inserted} lançamento${result.inserted === 1 ? '' : 's'} importado${result.inserted === 1 ? '' : 's'}${result.skipped ? ` (${result.skipped} já existia${result.skipped === 1 ? '' : 'm'})` : ''}.${projected}`,
      )
    },
    onError: () => toast.error('Não foi possível importar a fatura.'),
  })

  const undoBatch = useMutation({
    mutationFn: async (batchId: string) => {
      const { error } = await supabase.from('import_batches').delete().eq('id', batchId)
      if (error) throw error
    },
    onSuccess: () => {
      refresh()
      toast.success('Importação desfeita.')
    },
    onError: () => toast.error('Não foi possível desfazer.'),
  })

  return { importStatement, undoBatch }
}
