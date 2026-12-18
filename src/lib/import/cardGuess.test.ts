import { describe, expect, it } from 'vitest'
import { guessOtherCard, type CardParcel } from './cardGuess'

const p = (card_id: string, description: string, amount: number, competence_month = '2026-11-01'): CardParcel => ({ card_id, description, amount, competence_month })
const lines = [
  { description: 'Curso - Parcela 5/12', amount: 4106 },
  { description: 'Loja - Parcela 3/3', amount: 10333 },
  { description: 'Mercado', amount: 5000 },
]

describe('guessOtherCard', () => {
  it('avisa quando os parcelamentos continuam de outro cartão', () => {
    const parcels = [p('gu', 'Curso - Parcela 4/12', 4106), p('gu', 'Loja - Parcela 2/3', 10333)]
    expect(guessOtherCard(lines, parcels, '2026-12-01', 'ju')).toEqual({ cardId: 'gu', matches: 2 })
    expect(guessOtherCard(lines, parcels, '2026-12-01', 'gu')).toBeNull()
  })

  it('a mesma compra vista duas vezes (mês anterior e prevista) conta uma vez', () => {
    const parcels = [p('gu', 'Curso - Parcela 4/12', 4106), p('gu', 'Curso - Parcela 5/12', 4106, '2026-12-01')]
    expect(guessOtherCard(lines, parcels, '2026-12-01', 'ju')).toBeNull()
  })

  it('não avisa se o número da parcela não continua ou se o cartão escolhido combina igual', () => {
    const wrong = [p('gu', 'Curso - Parcela 9/12', 4106), p('gu', 'Loja - Parcela 1/3', 10333)]
    expect(guessOtherCard(lines, wrong, '2026-12-01', 'ju')).toBeNull()
    const both = ['gu', 'ju'].flatMap((c) => [p(c, 'Curso - Parcela 4/12', 4106), p(c, 'Loja - Parcela 2/3', 10333)])
    expect(guessOtherCard(lines, both, '2026-12-01', 'ju')).toBeNull()
  })
})
