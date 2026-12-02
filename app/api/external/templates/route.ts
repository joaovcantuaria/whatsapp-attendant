import { NextRequest, NextResponse } from 'next/server'
import { createServiceRoleClient } from '@/lib/supabase-server'

export const dynamic = 'force-dynamic'

// API externa de modelos (templates) do WhatsApp, autenticada pela API Key da empresa (header x-api-key).
//   GET  → lista os modelos da conta na Meta, com o status de aprovação
//   POST → cadastra vários modelos de uma vez e envia para aprovação da Meta
// Usada por integrações (ex.: ALAVAN) que precisam de um modelo para cada tipo de aviso.

const GRAPH = 'https://graph.facebook.com/v22.0'
const NAME_RE = /^[a-z0-9_]{1,512}$/

async function companyFromKey(request: NextRequest) {
  const apiKey = request.headers.get('x-api-key')
  if (!apiKey) return { error: NextResponse.json({ error: 'API Key obrigatória. Envie no header x-api-key.' }, { status: 401 }) }
  const supabase = createServiceRoleClient()
  const { data: keyData } = await supabase.from('api_keys').select('id, company_id, is_active, requests_count').eq('key', apiKey).single()
  if (!keyData || !keyData.is_active) return { error: NextResponse.json({ error: 'API Key inválida ou inativa' }, { status: 401 }) }
  await supabase.from('api_keys').update({ last_used_at: new Date().toISOString(), requests_count: ((keyData as any).requests_count || 0) + 1 }).eq('id', keyData.id)
  const { data: company } = await supabase.from('companies').select('whatsapp_token, whatsapp_business_account_id').eq('id', keyData.company_id).single()
  if (!company?.whatsapp_token || !company?.whatsapp_business_account_id) {
    return { error: NextResponse.json({ error: 'WhatsApp não configurado para esta empresa (falta o token ou a conta do WhatsApp Business).' }, { status: 400 }) }
  }
  return { supabase, companyId: keyData.company_id as string, token: company.whatsapp_token as string, waba: company.whatsapp_business_account_id as string }
}

// GET: modelos da conta direto da Meta (status sempre atualizado)
export async function GET(request: NextRequest) {
  try {
    const ctx = await companyFromKey(request)
    if ('error' in ctx) return ctx.error
    const out: { name: string; language: string; status: string; category: string; rejected_reason?: string }[] = []
    let url: string | null = `${GRAPH}/${ctx.waba}/message_templates?fields=name,language,status,category,rejected_reason&limit=200`
    for (let i = 0; url && i < 10; i++) {
      const r: Response = await fetch(url, { headers: { Authorization: `Bearer ${ctx.token}` } })
      const j: any = await r.json()
      if (!r.ok) return NextResponse.json({ error: `Falha ao consultar a Meta: ${j.error?.message || r.status}` }, { status: 502 })
      for (const t of j.data || []) out.push({ name: t.name, language: t.language, status: t.status, category: t.category, rejected_reason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : undefined })
      url = j.paging?.next || null
    }
    return NextResponse.json({ templates: out })
  } catch (error: any) {
    return NextResponse.json({ error: `Erro interno: ${error?.message || error}` }, { status: 500 })
  }
}

// POST: { templates: [{ name, language?, category?, body, examples: string[] }] }
export async function POST(request: NextRequest) {
  try {
    const ctx = await companyFromKey(request)
    if ('error' in ctx) return ctx.error
    const input = await request.json().catch(() => ({}))
    const list = Array.isArray(input.templates) ? input.templates.slice(0, 50) : []
    if (!list.length) return NextResponse.json({ error: 'Envie "templates": [{ name, body, examples }]' }, { status: 400 })

    // o que já existe na Meta não é criado de novo
    const existing = new Map<string, string>()
    try {
      const r = await fetch(`${GRAPH}/${ctx.waba}/message_templates?fields=name,language,status&limit=500`, { headers: { Authorization: `Bearer ${ctx.token}` } })
      const j: any = await r.json()
      for (const t of j.data || []) existing.set(`${t.name}|${t.language}`, t.status)
    } catch { /* segue: a Meta recusa duplicados de qualquer forma */ }

    const results = []
    for (const t of list) {
      const name = String(t.name || '').trim().toLowerCase()
      const language = String(t.language || 'pt_BR')
      const category = String(t.category || 'UTILITY').toUpperCase()
      const body = String(t.body || '').trim()
      const examples: string[] = Array.isArray(t.examples) ? t.examples.map((x: unknown) => String(x)) : []
      const varCount = (body.match(/\{\{\d+\}\}/g) || []).length
      if (!NAME_RE.test(name)) { results.push({ name, status: 'error', error: 'Nome inválido: use só letras minúsculas, números e _' }); continue }
      if (!body || body.length > 1024) { results.push({ name, status: 'error', error: 'Texto vazio ou maior que 1024 caracteres' }); continue }
      if (varCount !== examples.length) { results.push({ name, status: 'error', error: `O texto tem ${varCount} variável(is) e vieram ${examples.length} exemplo(s)` }); continue }
      const already = existing.get(`${name}|${language}`)
      if (already) { results.push({ name, status: 'exists', meta_status: already }); continue }

      const components: Record<string, unknown>[] = [{ type: 'BODY', text: body, ...(varCount ? { example: { body_text: [examples] } } : {}) }]
      const metaRes = await fetch(`${GRAPH}/${ctx.waba}/message_templates`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, language, category, components }),
      })
      const metaData: any = await metaRes.json().catch(() => ({}))
      if (!metaRes.ok) {
        results.push({ name, status: 'error', error: metaData.error?.error_user_msg || metaData.error?.message || `Meta respondeu ${metaRes.status}` })
        continue
      }
      // registra no BoraGerir para aparecer na tela de Modelos
      await ctx.supabase.from('message_templates').insert({
        company_id: ctx.companyId, name, language, category: category.toLowerCase(), body,
        variables: examples, status: (metaData.status || 'PENDING').toLowerCase(), meta_template_id: metaData.id || null,
      })
      results.push({ name, status: 'created', meta_status: metaData.status || 'PENDING' })
    }
    return NextResponse.json({ results })
  } catch (error: any) {
    return NextResponse.json({ error: `Erro interno: ${error?.message || error}` }, { status: 500 })
  }
}
