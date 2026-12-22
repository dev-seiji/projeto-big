import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { App } from './App'
import './index.css'
import { isConfigured } from './lib/api'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {isConfigured ? (
      <BrowserRouter>
        <App />
      </BrowserRouter>
    ) : (
      <p className="p-6">Falta configurar o endereço do Supabase. Veja o arquivo .env.example.</p>
    )}
  </StrictMode>,
)
