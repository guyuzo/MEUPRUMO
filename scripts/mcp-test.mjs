// Testa o servidor MCP publicado, com usuários descartáveis (removidos ao final).
// Uso: node scripts/mcp-test.mjs
import { createClient } from '@supabase/supabase-js'

process.loadEnvFile('.env.local')
const url = process.env.VITE_SUPABASE_URL
const publishable = process.env.VITE_SUPABASE_ANON_KEY
const admin = createClient(url, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false } })
const password = `Teste-${crypto.randomUUID()}`
const created = []
let failures = 0
const check = (label, ok, detail) => {
  if (!ok) failures++
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}${!ok ? ` — ${JSON.stringify(detail)}` : ''}`)
}

async function makeUser(tag) {
  const email = `mcp-${tag}-${Date.now()}@example.com`
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { full_name: tag } })
  if (error) throw error
  created.push(data.user.id)
  const client = createClient(url, publishable, { auth: { persistSession: false } })
  const { error: signIn } = await client.auth.signInWithPassword({ email, password })
  if (signIn) throw signIn
  const { data: perm } = await client.from('permissions').select('household_id').single()
  return { id: data.user.id, client, hh: perm.household_id }
}

const post = (token, body, headers = {}) =>
  fetch(`${url}/functions/v1/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify(body),
  })
const rpc = async (token, method, params) => (await (await post(token, { jsonrpc: '2.0', id: 1, method, params })).json()).result
const tool = async (token, name, args = {}) => JSON.parse((await rpc(token, 'tools/call', { name, arguments: args })).content[0].text)

try {
  const a = await makeUser('a')
  const b = await makeUser('b')
  const must = async (q) => {
    const { data, error } = await q
    if (error) throw error
    return data
  }
  await must(a.client.from('cards').insert([
    { household_id: a.hh, name: 'Nubank -- GU', closing_day: 17, due_day: 24 },
    { household_id: a.hh, name: 'Nubank -- JU', closing_day: 17, due_day: 24 },
  ]))
  await must(a.client.from('bank_accounts').insert({ household_id: a.hh, name: 'Nubank -- GU' }))
  const token = await must(a.client.rpc('create_api_key', { p_household_id: a.hh, p_name: 'Muse' }))
  const tokenB = await must(b.client.rpc('create_api_key', { p_household_id: b.hh, p_name: 'Muse' }))

  check('sem chave: 401', (await post('', { jsonrpc: '2.0', id: 1, method: 'ping' })).status === 401)
  check('chave errada: 401', (await post('prumo_errada', { jsonrpc: '2.0', id: 1, method: 'ping' })).status === 401)
  const viaHeader = await post('', { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'x-api-key': token })
  check('aceita x-api-key', viaHeader.status === 200, viaHeader.status)
  const init = await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })
  check('initialize', init?.serverInfo?.name === 'meu-prumo' && init.protocolVersion === '2025-06-18', init)
  check('notificação: 202', (await post(token, { jsonrpc: '2.0', method: 'notifications/initialized' })).status === 202)
  check('5 ferramentas', (await rpc(token, 'tools/list')).tools.length === 5)

  const options = await tool(token, 'list_options')
  check('lista cartões e conta', options.cards.length === 2 && options.accounts.length === 1, options)
  const ambiguous = await tool(token, 'add_expense', { amount: 45.9, description: 'Mercado', card: 'nubank' })
  check('cartão ambíguo: pergunta', !ambiguous.ok && ambiguous.error.includes('mais de uma'), ambiguous)
  const missing = await tool(token, 'add_expense', { amount: 45.9, description: 'Mercado' })
  check('sem cartão nem conta: pergunta', !missing.ok, missing)
  const exp = await tool(token, 'add_expense', { amount: 45.9, description: 'Mercado', card: 'nubank gu', category: 'alimentacao' })
  check('despesa no cartão', exp.ok && exp.amount === 45.9 && exp.category === 'Alimentação', exp)
  const dup = await tool(token, 'add_expense', { amount: 45.9, description: 'Supermercado', card: 'nubank gu' })
  check('mesmo valor: pede confirmação', dup.needs_confirmation === true, dup)
  const again = await tool(token, 'add_expense', { amount: 45.9, description: 'Supermercado', card: 'nubank gu', confirm_duplicate: true })
  check('confirmado: lança', again.ok, again)
  const pix = await tool(token, 'add_expense', { amount: 20, description: 'Padaria', account: 'nubank gu', payment_method: 'pix' })
  check('despesa na conta', pix.ok && pix.status === 'paid', pix)
  const income = await tool(token, 'add_income', { amount: 3000, description: 'Salário', account: 'Nubank -- GU', category: 'Salário' })
  check('ganho', income.ok && income.type === 'income', income)
  const tenis = await tool(token, 'add_expense', { amount: 600, description: 'Tênis', card: 'Nubank -- JU', installments: 6 })
  check('parcelado em 6x de 100', tenis.ok && tenis.installment_amount === 100, tenis)
  const bad = await tool(token, 'add_expense', { amount: -5, description: 'x', account: 'nubank gu' })
  check('valor negativo recusado', !bad.ok, bad)

  const rows = await must(a.client.from('transactions').select('*').eq('household_id', a.hh))
  check('10 linhas no banco, marcadas "Via Muse"', rows.length === 10 && rows.every((r) => r.notes === 'Via Muse' && r.created_by === a.id), rows.length)
  check('saldo da conta', (await must(a.client.from('account_balances').select('balance').eq('household_id', a.hh).single())).balance === 298000)
  check('list_recent: 5 lançamentos', (await tool(token, 'list_recent')).transactions.length === 5)

  check('outra casa não desfaz', !(await tool(tokenB, 'undo', { id: exp.id })).ok)
  const manual = await must(a.client.from('transactions').insert({ household_id: a.hh, kind: 'expense_variable', amount: 777, description: 'Manual', bank_account_id: rows.find((r) => r.bank_account_id).bank_account_id }).select('id').single())
  check('não desfaz o que a pessoa lançou', !(await tool(token, 'undo', { id: manual.id })).ok)
  const undone = await tool(token, 'undo', { id: tenis.id })
  check('desfaz as 6 parcelas', undone.removed === 6, undone)

  const { error: hash } = await a.client.from('api_keys').select('token_hash')
  check('hash não é legível', Boolean(hash))
  check('B não vê a chave de A', (await must(b.client.from('api_keys').select('id').eq('household_id', a.hh))).length === 0)
  const { error: foreign } = await b.client.rpc('create_api_key', { p_household_id: a.hh, p_name: 'x' })
  check('B não cria chave na casa de A', Boolean(foreign))
  await must(a.client.from('api_keys').delete().eq('household_id', a.hh))
  check('chave cancelada: 401', (await post(token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status === 401)
  check('lançamentos continuam', (await must(a.client.from('transactions').select('id').eq('household_id', a.hh))).length === 5)
} catch (e) {
  failures++
  console.error('ERRO', e)
} finally {
  for (const id of created) {
    const { error } = await admin.auth.admin.deleteUser(id)
    if (error) console.error('não removeu usuário de teste', id, error.message)
  }
}
console.log(failures ? `${failures} falha(s)` : 'Tudo certo')
process.exit(failures ? 1 : 0)
