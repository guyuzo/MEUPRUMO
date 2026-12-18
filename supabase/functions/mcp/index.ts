// Servidor MCP do Meu Prumo (Streamable HTTP, sem sessão): um assistente externo, como o Muse,
// lança despesas e ganhos com a chave gerada em Configurações › Assistentes.
// Publicar com verify_jwt = false: quem autentica é a chave "prumo_…", conferida por mcp_call no banco.
// Esta função não usa a chave de serviço; toda regra e permissão fica em mcp_call.

const URL_BASE = Deno.env.get('SUPABASE_URL')!
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const MAX_BODY = 64 * 1024

const INSTRUCTIONS = `Meu Prumo é o app de finanças da família. Use para lançar despesas e ganhos que a pessoa contar.
- Chame list_options antes do primeiro lançamento da conversa e use os nomes exatos. Cartão e conta podem ter o mesmo nome: card = compra no crédito; account = débito, Pix, dinheiro ou transferência.
- Não adivinhe cartão, conta ou valor: pergunte. A categoria você pode escolher da lista quando for óbvia; se não for, deixe em branco.
- Se a resposta trouxer needs_confirmation, nada foi lançado: mostre o parecido e pergunte.
- Depois de lançar, confirme em uma frase: valor, descrição, onde foi pago e, se parcelado, as parcelas.`

const text = (description: string) => ({ type: 'string', description })
const common = {
  amount: { type: 'number', description: 'Valor em reais, ex.: 45.90. Em compra parcelada, o valor TOTAL.' },
  description: text('Nome curto do lançamento, ex.: "Mercado".'),
  category: text('Nome da categoria, como em list_options. Omita se não souber.'),
  subcategory: text('Nome da subcategoria, se houver.'),
  person: text('Pessoa da casa a quem pertence, como em list_options. Omita se for da casa toda.'),
  date: text('Data no formato AAAA-MM-DD. Omita para hoje.'),
  notes: text('Observação opcional.'),
  confirm_duplicate: { type: 'boolean', description: 'true só depois que a pessoa confirmar que não é o mesmo lançamento.' },
}
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const TOOLS = [
  {
    name: 'list_options',
    title: 'Ver contas, cartões e categorias',
    description: 'Nomes dos cartões, contas, categorias e pessoas da casa, e a data de hoje. Chame antes de lançar.',
    inputSchema: object({}),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'add_expense',
    title: 'Lançar despesa',
    description: 'Lança um gasto. Informe card (cartão de crédito) OU account (débito, Pix, dinheiro). Para parcelar no cartão, use installments com o valor total.',
    inputSchema: object(
      {
        ...common,
        card: text('Cartão de crédito usado.'),
        account: text('Conta de onde saiu o dinheiro (débito, Pix, dinheiro).'),
        installments: { type: 'integer', minimum: 1, maximum: 72, description: 'Número de parcelas no cartão. Omita se à vista.' },
        payment_method: { type: 'string', enum: ['debit', 'pix', 'cash', 'boleto', 'transfer', 'other'], description: 'Só quando pago por account.' },
      },
      ['amount', 'description'],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'add_income',
    title: 'Lançar ganho',
    description: 'Lança um ganho (salário, venda, reembolso) em uma conta.',
    inputSchema: object({ ...common, account: text('Conta onde o dinheiro entrou.') }, ['amount', 'description', 'account']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'list_recent',
    title: 'Ver últimos lançamentos do assistente',
    description: 'Os 20 últimos lançamentos feitos por este assistente, com o id usado em undo.',
    inputSchema: object({}),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'undo',
    title: 'Desfazer lançamento',
    description: 'Apaga um lançamento feito por este assistente (em compra parcelada, todas as parcelas). Use só quando a pessoa pedir.',
    inputSchema: object({ id: text('id devolvido ao lançar ou em list_recent.') }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
]

type Json = Record<string, unknown>

/** null = chave inválida. */
async function call(token: string, tool: string, args: unknown = {}): Promise<Json | null> {
  const res = await fetch(`${URL_BASE}/rest/v1/rpc/mcp_call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` },
    body: JSON.stringify({ p_token: token, p_tool: tool, p_args: args }),
  })
  if (!res.ok) {
    console.error('mcp_call', tool, res.status, (await res.json().catch(() => ({})))?.code)
    throw new Error('db')
  }
  return await res.json()
}

const reply = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result })
const failure = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })

async function handle(message: Json, token: string) {
  const { id, method } = message
  const params = (message.params ?? {}) as Json
  // Notificações (sem id) não têm resposta.
  if (id === undefined || id === null) return null
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: VERSIONS.includes(params.protocolVersion as string) ? params.protocolVersion : VERSIONS[1],
        capabilities: { tools: {} },
        serverInfo: { name: 'meu-prumo', title: 'Meu Prumo', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      })
    case 'ping':
      return reply(id, {})
    case 'tools/list':
      return reply(id, { tools: TOOLS })
    case 'tools/call': {
      if (!TOOLS.some((t) => t.name === params.name)) return failure(id, -32602, 'Ferramenta desconhecida.')
      try {
        const result = (await call(token, params.name as string, params.arguments ?? {})) ?? { ok: false, error: 'Chave inválida.' }
        return reply(id, { content: [{ type: 'text', text: JSON.stringify(result) }], isError: result.ok !== true })
      } catch {
        return reply(id, {
          content: [{ type: 'text', text: 'Erro no Meu Prumo. Confira com list_recent se o lançamento entrou antes de tentar de novo.' }],
          isError: true,
        })
      }
    }
    default:
      return failure(id, -32601, 'Método não suportado.')
  }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } })

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })

  const token = req.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? req.headers.get('x-api-key') ?? ''
  const unauthorized = () => json(failure(null, -32001, 'Chave ausente ou inválida. Gere uma em Meu Prumo › Configurações.'), 401, { 'WWW-Authenticate': 'Bearer' })
  if (!token.startsWith('prumo_')) return unauthorized()
  try {
    if (!(await call(token, 'check'))) return unauthorized()
  } catch {
    return json(failure(null, -32603, 'Meu Prumo indisponível. Tente de novo.'), 503)
  }

  const raw = await req.text()
  if (raw.length > MAX_BODY) return json(failure(null, -32600, 'Pedido grande demais.'), 413)
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return json(failure(null, -32700, 'JSON inválido.'), 400)
  }
  const messages = Array.isArray(body) ? body : [body]
  if (messages.length === 0 || messages.length > 20 || messages.some((m) => !m || typeof m !== 'object')) {
    return json(failure(null, -32600, 'Pedido inválido.'), 400)
  }
  const replies = []
  for (const m of messages) {
    const r = await handle(m as Json, token)
    if (r) replies.push(r)
  }
  if (replies.length === 0) return new Response(null, { status: 202 })
  return json(Array.isArray(body) ? replies : replies[0])
})
