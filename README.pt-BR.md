# LibrePool

**Uma API compatível com OpenAI para reunir modelos e cotas gratuitas de vários provedores.**

O LibrePool é um roteador de modelos de inteligência artificial que você executa localmente. Ele reúne provedores e endpoints personalizados em uma única API, escolhe um modelo disponível para cada solicitação e pode tentar outro quando houver falhas ou limites de uso. As chaves dos provedores são armazenadas criptografadas.

[English](README.md) · [简体中文](README.zh-cn.md) · [العربية](README.ar.md) · **Português (Brasil)** · [Русский](README.ru.md) · [日本語](README.ja.md) · [Tiếng Việt](README.vi.md) · [Türkçe](README.tr.md) · [廣東話](README.zh-HK.md) · [한국어](README.ko.md) · [O'zbekcha](README.uz.md) · [Беларуская](README.be.md)

[Documentação completa em inglês](docs/en/README.md)

![Painel de modelos do LibrePool](repo-assets/github-hero.png)

## Recursos

- API compatível com OpenAI para chat, respostas, embeddings, imagens, áudio e outros recursos, conforme a disponibilidade dos provedores.
- Interfaces para clientes Anthropic, Gemini e, quando habilitada, Ollama.
- Roteamento automático, estratégias configuráveis e alternativas quando um provedor falha ou atinge um limite.
- Controle de uso por chave e painel para administrar provedores, modelos e estatísticas.
- Suporte a endpoints personalizados compatíveis com OpenAI, incluindo servidores locais.
- Integração com clientes e agentes de programação, incluindo Claude Code, Codex CLI, Gemini CLI, Cursor e outros.

A disponibilidade dos modelos e seus limites dependem de cada provedor e das chaves configuradas.

## Instalação

Uma instalação nova traz 108 modelos de 15 provedores e adaptadores para 130. Os demais modelos chegam por um catálogo assinado em api.librepool.com, que o roteador verifica com uma chave fixa e sincroniza duas vezes ao dia.

**Mac** ([Node.js](https://nodejs.org/) 22+):

```bash
npx librepool@latest start
```

Ou compile e execute a partir do código-fonte com Docker (requer Git, Docker e OpenSSL):

```bash
git clone https://github.com/librepool/librepool.git && cd librepool
printf "ENCRYPTION_KEY=%s\nPORT=3001\n" "$(openssl rand -hex 32)" > .env
docker compose up -d --build
```

Comandos para Windows, desenvolvimento local e backups: **[guia de instalação](docs/en/install/01-install.md)**. Os instaladores para desktop serão publicados em [Releases](https://github.com/librepool/librepool/releases); até lá, [compile o app](docs/en/install/01-install.md#desktop-app). Não há download para macOS: no Mac, execute `npx librepool@latest start`.

O LibrePool é um fork do [FreeLLMAPI](https://github.com/tashfeenahmed/freellmapi), de Tashfeen Ahmed.

## Primeiros passos

1. Abra [http://localhost:3001](http://localhost:3001). Com `npm run dev`, o painel de desenvolvimento fica em [http://localhost:5173](http://localhost:5173).
2. Na página **Keys**, adicione as chaves dos provedores que deseja usar.
3. Ajuste a ordem da **Fallback Chain**, se desejar.
4. Copie a chave unificada exibida no topo da página **Keys** e use-a nos seus aplicativos.

O primeiro acesso cria a conta do painel. A instalação padrão publica a porta somente neste computador (`127.0.0.1`), então um navegador neste computador cria a conta sem código. Se a porta estiver aberta para a sua rede local (`HOST_BIND=0.0.0.0`), se você usar `docker run` diretamente ou se houver um proxy reverso na frente, o formulário pedirá um código de configuração de uso único. O servidor mostra esse código no log ao iniciar: leia-o com `docker compose logs librepool`. Uma instalação anterior mantém o `docker-compose.yml` antigo e pede o código até que esse arquivo seja atualizado.

O painel oferece português entre os idiomas disponíveis; a opção pode ser alterada nas configurações.

## Usando a API

Configure seu cliente com a URL base `http://localhost:3001/v1` e a chave unificada. Por exemplo, usando o SDK Python da OpenAI:

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:3001/v1",
    api_key="librepool-sua-chave-unificada",
)

resposta = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Explique o que é uma API em uma frase."}],
)

print(resposta.choices[0].message.content)
```

O modelo `auto` permite que o roteador escolha entre os modelos disponíveis. Para exemplos de streaming, ferramentas, visão e outros endpoints, consulte a [referência da API](docs/en/api/01-rest-api.md). O cabeçalho `X-Routed-Via` identifica o provedor e o modelo que atenderam à solicitação.

Para configurar agentes de programação, consulte o [guia de clientes e agentes](docs/en/clients/01-agent-clients.md) e a [lista de agentes compatíveis](docs/en/clients/02-supported-agents.md).

## Comandos do projeto

Na raiz do repositório:

```bash
npm run dev    # inicia os servidores de desenvolvimento
npm test       # executa os testes
npm run build  # gera as versões de produção
npm run lint   # verifica servidor, CLI e cliente
```

## Documentação e contribuição

- [README completo em inglês](README.md)
- [Instalação e implantação](docs/en/install/01-install.md)
- [Referência da API](docs/en/api/01-rest-api.md)
- [Arquitetura](docs/en/architecture/00-high-level-index.md)
- [Como contribuir](CONTRIBUTING.md)
- [Política de segurança](SECURITY.md)

O projeto é distribuído sob a [licença MIT](LICENSE).
