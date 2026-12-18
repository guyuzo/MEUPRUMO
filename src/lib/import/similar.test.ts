import { describe, expect, it } from 'vitest'
import { findSimilar, type ExistingTx, type FileLine } from './similar'

const line = (id: string, date: string, description: string, amount: number): FileLine => ({ id, date, description, amount, comparable: true })
const tx = (id: string, date: string, description: string, amount: number, inPlan = false): ExistingTx => ({ id, date, description, amount, inPlan })

describe('findSimilar', () => {
  it('acha gasto lançado à mão com o mesmo valor e data próxima, mesmo com outro nome', () => {
    const result = findSimilar([line('a', '2026-10-10', 'SUPERMERCADO XYZ LTDA', 5000)], [tx('m1', '2026-10-09', 'Mercado', 5000)], new Set())
    expect(result.get('a')).toEqual({ source: 'existing', tx: tx('m1', '2026-10-09', 'Mercado', 5000), by: 'amount' })
  })

  it('ignora valor diferente ou data longe demais', () => {
    const existing = [tx('m1', '2026-10-10', 'Mercado', 5001), tx('m2', '2026-10-20', 'Mercado', 5000)]
    expect(findSimilar([line('a', '2026-10-10', 'MERCADO', 5000)], existing, new Set()).size).toBe(0)
  })

  it('cada gasto existente vale para uma linha só (a de data mais próxima)', () => {
    const result = findSimilar(
      [line('a', '2026-10-08', 'UBER', 2000), line('b', '2026-10-10', 'UBER *TRIP', 2000)],
      [tx('m1', '2026-10-10', 'Uber', 2000)],
      new Set(),
    )
    expect(result.get('a')).toMatchObject({ source: 'existing', tx: { id: 'm1' } })
    expect(result.has('b')).toBe(false)
  })

  it('parcelas diferentes da mesma compra não são duplicadas', () => {
    const result = findSimilar([line('a', '2026-10-10', 'LOJA 04/10', 1000)], [tx('p3', '2026-10-10', 'LOJA 03/10', 1000)], new Set())
    expect(result.size).toBe(0)
  })

  it('linha repetida no próprio arquivo aponta para a primeira', () => {
    const result = findSimilar([line('a', '2026-10-10', 'IFOOD', 3000), line('b', '2026-10-10', 'IFOOD', 3000)], [], new Set())
    expect(result.get('b')).toEqual({ source: 'file', lineId: 'a' })
    expect(result.has('a')).toBe(false)
  })

  it('parcela prevista desta fatura: qualquer data e centavos de diferença (renomeada pela pessoa)', () => {
    const projected = { ...tx('pr', '2026-11-17', 'Tablet - Parcela 3/10', 6490), installment: true, projected: true }
    const result = findSimilar([line('a', '2026-12-17', 'TIKTOK SHOP TABLET', 6491)], [projected], new Set())
    expect(result.get('a')).toMatchObject({ source: 'existing', tx: { id: 'pr' } })
  })

  describe('parcelamento que já está na fatura', () => {
    const plan = (id: string, description: string, amount: number) => ({ ...tx(id, '2026-12-23', description, amount, true), installment: true })

    it('mesmo nome e valor, com data bem diferente', () => {
      const result = findSimilar([line('a', '2026-11-17', 'Youpix - Parcela 3/6', 14710)], [plan('p', 'YOUPIX (3/6)', 14710)], new Set())
      expect(result.get('a')).toMatchObject({ tx: { id: 'p' }, by: 'both' })
    })

    it('só o nome ou só o valor também pergunta', () => {
      const name = findSimilar([line('a', '2026-11-17', 'Youpix - Parcela 3/6', 20000)], [plan('p', 'YOUPIX (3/6)', 14710)], new Set())
      expect(name.get('a')).toMatchObject({ by: 'name' })
      const amount = findSimilar([line('a', '2026-11-17', 'AMAZON BR - Parcela 3/10', 6499)], [plan('p', 'Amazon TV (3/10)', 6499)], new Set())
      expect(amount.get('a')).toMatchObject({ by: 'amount' })
    })

    it('mesmo valor com outro total de parcelas e outro nome é outra compra', () => {
      expect(findSimilar([line('a', '2026-11-17', 'LOJA 2/5', 6499)], [plan('p', 'Amazon TV (3/10)', 6499)], new Set()).size).toBe(0)
    })

    it('fica com a linha mais parecida, não com a primeira do arquivo', () => {
      const lines = [line('a', '2026-11-10', 'PADARIA', 14710), line('b', '2026-11-17', 'Youpix - Parcela 3/6', 14710)]
      const result = findSimilar(lines, [plan('p', 'YOUPIX (3/6)', 14710)], new Set())
      expect([...result.keys()]).toEqual(['b'])
    })

    it('estorno não é par de parcela', () => {
      expect(findSimilar([line('a', '2026-11-17', 'YOUPIX', -14710)], [plan('p', 'YOUPIX (3/6)', 14710)], new Set()).size).toBe(0)
    })
  })

  it('pula linhas já reconhecidas como lançadas', () => {
    const result = findSimilar([line('a', '2026-10-10', 'MERCADO', 5000)], [tx('m1', '2026-10-10', 'Mercado', 5000)], new Set(['a']))
    expect(result.size).toBe(0)
  })
})
