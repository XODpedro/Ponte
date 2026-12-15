<p align="center">
  <img src="server/public/icons/icon-192.png" width="72" alt="Ponte logo"/>
</p>

<h1 align="center">Ponte</h1>

<p align="center">
  Control your Mac from your phone, from anywhere, without relying on third-party apps.
</p>

<p align="center">
  <img src="https://img.shields.io/github/stars/XODpedro/Ponte?style=flat-square&color=ededed&labelColor=161616" alt="Stars"/>
  <img src="https://img.shields.io/badge/license-AGPL--3.0-ededed?style=flat-square&labelColor=161616" alt="License: AGPL-3.0"/>
  <img src="https://img.shields.io/badge/WebRTC-end--to--end%20encrypted-ededed?style=flat-square&labelColor=161616" alt="WebRTC"/>
  <img src="https://img.shields.io/badge/pairing-ECDSA%20P--256-ededed?style=flat-square&labelColor=161616" alt="ECDSA"/>
  <img src="https://img.shields.io/badge/Node.js-server-ededed?style=flat-square&logo=nodedotjs&logoColor=white&labelColor=161616" alt="Node.js"/>
  <img src="https://img.shields.io/badge/Electron-macOS%20agent-ededed?style=flat-square&logo=electron&logoColor=white&labelColor=161616" alt="Electron"/>
  <img src="https://img.shields.io/badge/PWA-phone%20client-ededed?style=flat-square&logo=pwa&logoColor=white&labelColor=161616" alt="PWA"/>
</p>

<p align="center">
  <img src="docs/screenshots.png" alt="Ponte: computer list, pairing, remote session and the Mac app"/>
</p>
<p align="center"><sub>Computer list · pairing with a one-time code · remote session · Mac menu-bar app</sub></p>

---

```
Phone (web app) ──code / signalling──▶ Ponte server ◀────── Mac (Ponte app)
      ▲                                                            │
      └──── screen video + mouse/keyboard (WebRTC, direct and encrypted) ────┘
```

- **server/**: Node server (Express + WebSocket + Turso/libSQL). Handles registrations, codes and pairings, and puts the two devices in touch. It also serves the phone app.
- **agent/**: Mac app (Electron). Lives in the menu bar, generates codes, streams the screen and receives mouse and keyboard input.
- **server/public/**: phone app (PWA). Open it in Safari and add it to the Home Screen.

## Quick start

```bash
git clone https://github.com/XODpedro/Ponte.git
cd Ponte
```

Run the server locally (port 3000):

```bash
cd server
npm install
npm start
```

Build the Mac app (in another terminal):

```bash
cd agent
npm install
npm run dist   # creates the .dmg in agent/dist/
```

The phone needs HTTPS, so for real use deploy the server (see [Put the server online](#1-put-the-server-online-render)).

## Pairing rules

- The **code is generated on the Mac**: 8 characters, valid for 5 minutes and single-use. Generating a new code invalidates the previous one.
- **1 Mac = 1 phone.** If you use a code on a new phone, the old one loses access immediately. It also loses its session, if one is open.
- **1 phone = several Macs.** Each Mac shows up in the phone's list.
- You can unpair from either side: on the Mac press "Unpair", on the phone tap ⋯ and then "Remove".

## Security

- Each device creates its own **key pair** (ECDSA P-256). The private key never leaves the device: on the phone it is stored as non-extractable.
- When pairing, each side **stores the other's public key**. Both show a **6-digit verification code**, which must match.
- Every connection is **signed in both directions**: the phone's offer with a challenge from the Mac, and the Mac's answer. That way, not even someone who controls the server can connect to your Mac or get in the middle.
- Video and input travel over WebRTC, encrypted end to end (DTLS-SRTP), and most of the time directly between the two devices.
- If the server loses the Mac's registration, the Mac registers again on its own (and asks for a new code to pair the phone again).
- Tokens are stored only as hashes. Code guessing is rate-limited (10 attempts every 10 minutes per IP).
- The Mac shows a notification when someone starts controlling it, and you can end the session from the menu bar.

## 1. Put the server online (Render)

1. Create a GitHub repository with this folder.
2. On Render, create a **Web Service** from the repository:
   - Root directory: `server`
   - Build command: `npm install`
   - Start command: `npm start`
3. **Database (Turso, free):** create an account at https://app.turso.tech, create a database and copy its **URL** (`libsql://...`) and a **token**. On Render, under *Environment*, add:
   - `TURSO_DATABASE_URL` = the URL
   - `TURSO_AUTH_TOKEN` = the token

   This way the server can restart or go to sleep without losing pairings. Without these variables it uses a local file, which is lost when Render restarts.
4. Note the address, for example `https://ponte-xxxx.onrender.com`.

To test at home: `cd server && npm install && npm start` starts on `http://localhost:3000`, with a local SQLite file. The phone only works over **HTTPS**, so to use the phone you need the server on Render.

### TURN (only if the connection fails)

Normally the devices connect directly (STUN). On some mobile or corporate networks that isn't possible and a TURN server is needed to relay the traffic. If you see "Couldn't connect directly", configure on the server:

```
TURN_URLS=turn:your-turn:3478,turns:your-turn:5349
TURN_USERNAME=...
TURN_CREDENTIAL=...
```

You can run your own TURN server (`coturn`) on a cheap VPS, so you still don't depend on anyone.

## 2. Mac app

```bash
cd agent
npm install
npm run dist # builds the .dmg in agent/dist/
```

Install Ponte from the .dmg. Since the app isn't signed, the first time open it with right-click → Open. For development you can also use `npm start`, but then the permissions are tied to Electron/Terminal and not to Ponte.

The first time:
1. Enter the server address and press **Connect**.
2. Grant the two permissions the app asks for:
   - **Screen Recording**, so the phone can see the screen;
   - **Accessibility**, so the phone can control the mouse and keyboard.

   After granting them, quit and reopen Ponte.
3. Turn on **Open at login**.
4. Press **Generate code**.

## 3. Phone app

1. In Safari, open the server address.
2. Tap Share → **Add to Home Screen**.
3. Open Ponte, tap **＋** and enter the code.
4. Check that the verification code matches the one shown on the Mac.

### Gestures (like a trackpad)

| Gesture | Action |
|---|---|
| Drag 1 finger | move the cursor (the faster, the further it goes) |
| Tap | click |
| Double tap | double click |
| Long press and drag | drag or select |
| 2-finger tap | right click |
| Drag 2 fingers | scroll |
| Pinch | zoom (the image follows the cursor) |
| 3-finger tap | show or hide the keyboard |

The bottom bar has the keyboard and the ⌘ ⌥ ⌃ ⇧ keys. These stay active until you press the next key: for example, ⌘ and then C gives ⌘C. There are also esc, tab, the arrows, ⏎, ⌫, right click and ✕ to exit.

## Known limitations

- **Lid closed:** macOS goes to sleep and, while asleep, the Mac can't be reached. Ponte stops it from sleeping on its own due to inactivity, but you have to leave the lid open. The alternative is to keep it on power with an external display (clamshell mode).
- **Locked screen:** works. You can see the lock screen on the phone and type your password from the phone to unlock the Mac.
- Only the main display is shared, without audio.

## Testing done

- The server was tested end to end: registration, single-use codes, the 1 Mac → 1 phone rule, switching phones, one phone with several Macs, presence, rate limiting and signalling relay.
- Signatures and the verification code were tested between Node (Mac) and WebCrypto (phone).
- A real WebRTC session was run between the phone app and the Mac streaming code (with a simulated screen), including video, taps, right click, ⌘+key and text.
- **Tested on a real Mac:** the macOS permissions (Screen Recording and Accessibility), mouse and keyboard through nut.js, and unlocking a locked Mac by typing the password from the phone.

## License

Ponte is licensed under the **[GNU AGPL v3](LICENSE)** with an additional attribution term (see [NOTICE](NOTICE)):

- You can use, study, change and share Ponte, including running it as a service.
- If you distribute it or run a modified version for other people, you must publish your source code under the same license.
- The **"Made by XODpedro"** credit, with its link to this repository, must stay visible in the app.
