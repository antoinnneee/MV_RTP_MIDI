# Sirènes · RTP MIDI

Application locale d’envoi et de réception MIDI sur le réseau, compatible avec le protocole de session **AppleMIDI** utilisé par Configuration audio et MIDI sur macOS/iOS et par `rtpMIDI` sous Windows.

## Démarrage

Prérequis : Node.js 18 ou plus récent.

- Sous Windows, double-cliquer sur `start.bat`.
- Ou, depuis un terminal dans ce dossier :

```powershell
node src\server.js
```

L’interface s’ouvre sur <http://127.0.0.1:4780>. La session réseau tente d’abord les ports UDP **5004** (contrôle) et **5005** (MIDI). Si cette paire est occupée, l’application sélectionne automatiquement la paire libre suivante.

## Lancer deux instances simultanément

1. Démarrer la première avec `start.bat`.
2. Démarrer la seconde avec `start-second.bat`.

Les instances utilisent des ressources séparées :

| Instance | Interface locale | Contrôle RTP-MIDI | Données MIDI | Configuration |
|---|---:|---:|---:|---|
| Principale | 4780 | 5004 | 5005 | `settings.json` |
| Seconde | 4781 | 5010 | 5011 | `settings.instance-2.json` |

La deuxième interface est disponible sur <http://127.0.0.1:4781>. Son nom Bonjour par défaut est `Sirenes RTP MIDI 2`. Chaque instance peut ensuite être configurée indépendamment depuis sa propre interface.

Pour créer d’autres instances, reprendre les quatre variables du lanceur : `RTP_MIDI_HTTP_PORT`, `RTP_MIDI_PORT`, `RTP_MIDI_SESSION_NAME` et `RTP_MIDI_SETTINGS_FILE`. Chaque instance doit avoir un port HTTP, une paire UDP et un fichier de configuration uniques.

## Connexion avec un Mac, iPhone ou iPad

1. Placer les appareils sur le même réseau local.
2. Sur macOS, ouvrir **Configuration audio et MIDI** → **Studio MIDI** → **Réseau**.
3. La session `Sirènes · RTP MIDI` doit apparaître dans l’annuaire Bonjour. La sélectionner puis cliquer sur **Connecter**.
4. Il est également possible d’initier la connexion depuis l’application en cliquant sur un appareil détecté ou en indiquant son IP et son port de contrôle.

Sur iOS/iPadOS, utiliser une application qui expose une session MIDI réseau AppleMIDI. L’application accepte automatiquement les invitations tant que l’option correspondante est active.

## Fonctions

- découverte et annonce Bonjour/mDNS `_apple-midi._udp` ;
- invitations AppleMIDI entrantes et sortantes sur les deux ports UDP ;
- synchronisation d’horloge à 10 kHz et mesure de latence ;
- envoi/réception RTP-MIDI 1.0 ;
- plusieurs pairs simultanés ;
- clavier MIDI tactile et clavier d’ordinateur ;
- Note On/Off, Control Change, Program Change, Pitch Bend, SysEx/octets bruts ;
- commande panique sur les 16 canaux et moniteur temps réel ;
- connexion manuelle si le multicast Bonjour est filtré.

## Réseau et pare-feu

Autoriser `node.exe` sur les réseaux privés lorsque Windows le demande. Les ports à autoriser sont :

- UDP 5004 et 5005 pour l’instance principale, 5010 et 5011 pour la seconde (ou les paires choisies dans les interfaces) ;
- UDP 5353 multicast pour Bonjour/mDNS ;
- TCP 4780 et 4781 uniquement en local pour les interfaces (`127.0.0.1`).

Le MIDI réseau n’est ni chiffré ni authentifié. Utiliser cette application sur un réseau local de confiance ; désactiver l’acceptation automatique sur un réseau partagé.

## Tests

```powershell
node --test
```

Les tests valident les codecs AppleMIDI/RTP-MIDI/Bonjour et établissent une vraie session UDP locale entre deux participants avant d’échanger une note.

## Références de protocole

- [Apple — MIDI Network Driver Protocol](https://developer.apple.com/library/archive/documentation/Audio/Conceptual/MIDINetworkDriverProtocol/MIDI/MIDI.html)
- [IETF RFC 6295 — RTP Payload Format for MIDI](https://www.rfc-editor.org/rfc/rfc6295.html)
- [Apple Bonjour](https://developer.apple.com/bonjour/)
