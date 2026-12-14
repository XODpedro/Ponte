# Ponte

Controla o teu Mac a partir do telemóvel, de qualquer sítio, sem depender de outras apps.

```
 Telemóvel (app web)  ──código / sinalização──▶  Servidor Ponte  ◀──────  Mac (app Ponte)
          ▲                                                                   │
          └──────────── vídeo do ecrã + rato/teclado (WebRTC, direto e cifrado) ──┘
```

- **server/**: servidor Node (Express + WebSocket + Turso/libSQL). Trata dos registos, dos códigos e das associações, e põe os dois aparelhos em contacto. Também serve a app do telemóvel.
- **agent/**: app do Mac (Electron). Fica na barra de menus, gera códigos, transmite o ecrã e recebe o rato e o teclado.
- **server/public/**: app do telemóvel (PWA). Abre-se no Safari e adiciona-se ao ecrã principal.

## Regras de associação

- O **código é gerado no Mac**: 8 caracteres, válido 5 minutos e de uso único. Gerar um código novo invalida o anterior.
- **1 Mac = 1 telemóvel.** Se usares um código num telemóvel novo, o antigo perde o acesso no mesmo instante. Também perde a sessão, se tiver uma aberta.
- **1 telemóvel = vários Macs.** Cada Mac aparece na lista do telemóvel.
- Podes desassociar dos dois lados: no Mac carregas em "Desassociar", no telemóvel em ⋯ e depois "Remover".

## Segurança

- Cada aparelho cria o seu **par de chaves** (ECDSA P-256). A chave privada nunca sai do aparelho: no telemóvel fica guardada como não-exportável.
- No emparelhamento, cada lado **guarda a chave pública do outro**. Os dois mostram um **código de verificação de 6 dígitos**, que tem de ser igual.
- Cada ligação vai **assinada nos dois sentidos**: a oferta do telemóvel com um desafio do Mac, e a resposta do Mac. Assim, nem quem controla o servidor consegue ligar-se ao teu Mac nem meter-se no meio.
- O vídeo e o input vão por WebRTC, cifrados ponta a ponta (DTLS-SRTP), e na maior parte das vezes diretamente entre os dois aparelhos.
- Se o servidor perder o registo do Mac, o Mac regista-se de novo sozinho (e pede um código novo para voltar a associar o telemóvel).
- Os tokens ficam guardados só como hash. Há limite de tentativas para adivinhar códigos (10 em cada 10 minutos por IP).
- O Mac mostra uma notificação quando alguém começa a controlá-lo, e podes terminar a sessão na barra de menus.

## 1. Pôr o servidor online (Render)

1. Cria um repositório no GitHub com esta pasta.
2. No Render, cria um **Web Service** a partir do repositório:
   - Root directory: `server`
   - Build command: `npm install`
   - Start command: `npm start`
3. **Base de dados (Turso, grátis):** cria uma conta em https://app.turso.tech, cria uma base de dados e copia o **URL** (`libsql://...`) e um **token**. No Render, em *Environment*, acrescenta:
   - `TURSO_DATABASE_URL` = o URL
   - `TURSO_AUTH_TOKEN` = o token

   Assim o servidor pode reiniciar ou adormecer sem perder as associações. Sem estas variáveis, usa um ficheiro local, que se perde quando o Render reinicia.
4. Fica com o endereço, por exemplo `https://ponte-xxxx.onrender.com`.

Para testar em casa: `cd server && npm install && npm start` arranca em `http://localhost:3000`, com um ficheiro SQLite local. O telemóvel só funciona com **HTTPS**, por isso para usar o telemóvel precisas do servidor no Render.

### TURN (só se a ligação falhar)

Normalmente os aparelhos ligam-se diretamente (STUN). Em algumas redes móveis ou empresariais isso não é possível e é preciso um servidor TURN que faça de intermediário. Se vires "Não foi possível ligar diretamente", configura no servidor:

```
TURN_URLS=turn:o-teu-turn:3478,turns:o-teu-turn:5349
TURN_USERNAME=...
TURN_CREDENTIAL=...
```

Podes instalar o teu próprio TURN (`coturn`) numa VPS barata, para continuares sem depender de ninguém.

## 2. App do Mac

```bash
cd agent
npm install
npm run dist        # cria o .dmg em agent/dist/
```

Instala o Ponte a partir do .dmg. Como a app não está assinada, da primeira vez abre-a com clique direito → Abrir. Para desenvolver também podes usar `npm start`, mas nesse caso as permissões ficam associadas ao Electron/Terminal e não ao Ponte.

Da primeira vez:
1. Escreve o endereço do servidor e carrega em **Ligar**.
2. Dá as duas permissões que a app pede:
   - **Gravação de ecrã**, para o telemóvel ver o ecrã;
   - **Acessibilidade**, para o telemóvel controlar o rato e o teclado.

   Depois de as dar, fecha e volta a abrir o Ponte.
3. Ativa **Abrir ao iniciar sessão**.
4. Carrega em **Gerar código**.

## 3. App do telemóvel

1. No Safari, abre o endereço do servidor.
2. Toca em Partilhar → **Adicionar ao ecrã principal**.
3. Abre o Ponte, toca em **＋** e introduz o código.
4. Confirma que o código de verificação é igual ao que aparece no Mac.

### Gestos (como um trackpad)

| Gesto | Ação |
|---|---|
| Arrastar 1 dedo | mover o cursor (quanto mais rápido, mais longe vai) |
| Toque | clique |
| Dois toques | duplo clique |
| Toque longo e arrastar | arrastar ou selecionar |
| Toque com 2 dedos | clique direito |
| Arrastar 2 dedos | scroll |
| Beliscar | zoom (a imagem segue o cursor) |
| Toque com 3 dedos | mostrar ou esconder o teclado |

Na barra de baixo tens o teclado e as teclas ⌘ ⌥ ⌃ ⇧. Estas ficam ativas até carregares na tecla seguinte: por exemplo, ⌘ e depois C dá ⌘C. Tens também esc, tab, as setas, ⏎, ⌫, o clique direito e ✕ para sair.

## Limitações a saber

- **Tampa fechada:** o macOS adormece e, enquanto dorme, o Mac não está acessível. O Ponte impede que adormeça sozinho por inatividade, mas tens de deixar a tampa aberta. A outra hipótese é ligá-lo à corrente com um ecrã externo (modo clamshell).
- **Ecrã bloqueado:** o vídeo funciona, mas o macOS pode bloquear o teclado simulado no ecrã de login. Testa no teu Mac antes de depender disso.
- Só é partilhado o ecrã principal, sem áudio.

## Testes feitos

- O servidor foi testado de ponta a ponta: registo, códigos de uso único, a regra 1 Mac → 1 telemóvel, troca de telemóvel, um telemóvel com vários Macs, presença, limite de tentativas e o encaminhamento da sinalização.
- As assinaturas e o código de verificação foram testados entre Node (Mac) e WebCrypto (telemóvel).
- Foi feita uma sessão WebRTC real entre a app do telemóvel e o código de streaming do Mac (com o ecrã simulado), incluindo vídeo, toques, clique direito, ⌘+tecla e texto.
- **Ainda não testado:** a app do Mac a correr num Mac a sério, ou seja, as permissões do macOS e o rato e o teclado com nut.js. Isso só se pode testar no teu Mac.
