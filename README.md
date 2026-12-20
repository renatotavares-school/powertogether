# Powertogether — Team Management Portal

Portal de gestão desportiva da equipa Powertogether.

## Stack
- React + TypeScript + Vite
- Interface inspirada no SAP Fiori
- Neon PostgreSQL 17 + Neon Managed Auth (Better Auth)
- Cloudflare Pages

## Desenvolvimento local
```bash
npm install
cp .env.example .env
npm run dev
```

## Build
```bash
npm run build
```

## Cloudflare Pages
- Framework preset: Vite
- Build command: `npm run build`
- Build output directory: `dist`
- Root directory: `/`
- SPA fallback: `public/_redirects`

A variável pública `VITE_NEON_AUTH_URL` está configurada como fallback em `src/lib/auth.ts`. Pode também ser definida nas variáveis de ambiente do Cloudflare Pages.

## Estado
- [x] Estrutura inicial da aplicação
- [x] Login com Neon Managed Auth
- [x] Sessões e logout
- [x] Registo público desativado
- [x] Layout inicial da área privada
- [ ] Criar conta do administrador
- [ ] Validar login real em produção
- [ ] Configurar domínio de produção no Neon Auth
- [ ] Deployment Cloudflare Pages
- [ ] Integrar logótipo oficial como asset
