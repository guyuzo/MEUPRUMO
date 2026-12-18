import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { useHousehold } from '@/hooks/useHousehold'
import { supabase } from '@/lib/supabase'

/** Chave de um assistente externo (ex.: Muse) que lança despesas e ganhos. O valor só aparece ao criar. */
export interface ApiKey {
  id: string
  name: string
  token_hint: string
  created_at: string
  last_used_at: string | null
}

export const MCP_URL = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/mcp`

export function useApiKeys() {
  const householdId = useHousehold().current.household.id
  return useQuery({
    queryKey: ['api_keys', householdId],
    queryFn: async (): Promise<ApiKey[]> => {
      const { data, error } = await supabase
        .from('api_keys')
        .select('id, name, token_hint, created_at, last_used_at')
        .eq('household_id', householdId)
        .order('created_at')
      if (error) throw error
      return data
    },
  })
}

export function useApiKeyMutations() {
  const queryClient = useQueryClient()
  const householdId = useHousehold().current.household.id
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['api_keys', householdId] })

  const createKey = useMutation({
    mutationFn: async (name: string) => {
      const { data, error } = await supabase.rpc('create_api_key', { p_household_id: householdId, p_name: name })
      if (error) throw error
      return data as string
    },
    onSuccess: refresh,
    onError: () => toast.error('Não foi possível gerar a chave.'),
  })

  const revokeKey = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from('api_keys').delete().eq('id', id)
      if (error) throw error
    },
    onSuccess: () => {
      refresh()
      toast.success('Chave cancelada.')
    },
    onError: () => toast.error('Não foi possível cancelar a chave.'),
  })

  return { createKey, revokeKey }
}
