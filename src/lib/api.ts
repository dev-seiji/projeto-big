import { createDemoApi } from './demo'
import { createSupabaseApi } from './supabase'
import type { Api } from './types'

const { VITE_SUPABASE_URL: url, VITE_SUPABASE_PUBLISHABLE_KEY: key, VITE_DEMO, DEV } = import.meta.env

export const isDemo = VITE_DEMO === 'true' || (DEV && !url)
export const isConfigured = isDemo || Boolean(url && key)

// `main.tsx` só monta o app quando `isConfigured`, então `api` nunca é usada vazia.
export const api = (isDemo ? createDemoApi() : isConfigured ? createSupabaseApi(url!, key!) : null) as Api
