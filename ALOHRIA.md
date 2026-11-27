# cr-meet — Yogurt branché sur Mistral

Note de passation pour Gwendal. Objectif : intégrer la prise de notes de réunion nativement dans Alohub.

## Ce que c'est

Une copie de [Yogurt](https://github.com/FrigadeHQ/yogurt) (licence MIT, version 0.3.80). C'est une app de bureau (Electron) qui enregistre le micro et le son de l'appel, sans bot dans la réunion, puis transcrit et résume.

On a remplacé les modèles locaux par l'API Mistral :

| Rôle | Yogurt d'origine (sur le Mac) | cr-meet (API Mistral) |
|------|-------------------------------|------------------------|
| Transcription | Whisper large-v3-turbo | `voxtral-small-transcribe-3` |
| Notes, résumé, questions | Gemma 4 E4B | `mistral-large-latest` (Mistral Large 4) |
| Recherche entre réunions | EmbeddingGemma (local) | inchangé, reste en local (320 Mo) |

Sans clé Mistral, l'app retombe sur les modèles locaux, comme avant.

## Lancer en local

Il faut Node 24, pnpm 10.7.0, CMake et, sur Mac, les Xcode Command Line Tools.

```sh
pnpm install --frozen-lockfile
pnpm -C app native                  # compile les modules audio (la première fois)
cp app/.env.example app/.env.local  # puis colle la clé MISTRAL_API_KEY
pnpm dev
```

Pour ne pas mélanger avec un Yogurt déjà installé : `YOGURT_USER_DATA="$HOME/Library/Application Support/Yogurt-dev" pnpm dev`.

La clé est lue dans `app/.env.local` en dev, ou dans `<profil>/.env.local` pour une app compilée (`~/Library/Application Support/Yogurt/.env.local` sur Mac). `.env.local` est ignoré par git : ne jamais commiter de clé.

## Ce qui a changé dans le code

Tout tient en un fichier, plus quatre branchements :

- **`app/src/main/mistral.ts`** (nouveau) : tout ce qui parle à Mistral.
  - `MistralEngine` : moteur de notes. Appelle `/v1/chat/completions` en streaming. Implémente l'interface `Engine` de Yogurt et délègue la recherche (embeddings) au moteur local.
  - `createMistralTranscriber` : transcription. Envoie chaque morceau d'audio (WAV 16 kHz) à `/v1/audio/transcriptions`, remet les segments sur le temps de la réunion. Envoie les prénoms, entreprises et mots perso en `context_bias` pour qu'ils soient bien écrits.
  - `loadEnvFiles` : lecture de `.env.local`.
- **`app/src/main/index.ts`** : charge la clé au démarrage, et utilise `MistralEngine` quand elle est là.
- **`app/src/main/asr/index.ts`** : utilise Voxtral à la place de whisper-server quand la clé est là.
- **`app/src/main/setup.ts`** : avec la clé, l'app ne télécharge plus Whisper ni Gemma.
- **`app/test/catalog.test.ts`** : le garde-fou « rien ne quitte le Mac » autorise désormais `api.mistral.ai`, et uniquement depuis `mistral.ts`.

Point d'attention : Mistral Large 4 réfléchit toujours avant de répondre (pas de mode sans réflexion), et cette réflexion compte dans `max_tokens`. On envoie `reasoning_effort: low` et on ajoute 8 192 tokens de marge au budget. Sans ça, les réponses courtes reviennent vides.

## Tests

```sh
pnpm -C app typecheck
pnpm -C app test                                                       # 3 359 tests, sans appel réseau
cd app && MISTRAL_LIVE=1 pnpm exec vitest run test/mistral.live.test.ts  # vrais appels Mistral, quelques centimes
```

Testé de bout en bout le 27/11/2026 : import d'un audio de réunion en français, transcription juste, résumé correct (décisions, budget, qui fait quoi).

Pas encore testé : un vrai appel au micro (Zoom, Meet, Teams) avec cette version.

## Limites connues

- **Titres du résumé en anglais.** « Next steps » et « You: » viennent des consignes de Yogurt (`app/src/main/prompts.ts`), pas de Mistral. À traduire.
- **Confidentialité.** L'audio et les transcriptions partent chez Mistral (entreprise française, hébergement UE). L'app affiche encore les mentions d'origine (« Enregistré sur ce Mac », « tout reste sur votre ordinateur ») : à corriger avant de montrer l'outil à un client.
- **Mot à mot en direct.** Les lectures rapides pendant l'appel ne sont pas envoyées à Voxtral, pour ne pas payer chaque seconde deux fois. Sur Mac (macOS 26), le mot à mot en direct vient de la reconnaissance vocale d'Apple, en local. La transcription finale vient de Voxtral.
- **Coût.** Environ 0,004 $ par minute et par piste. Yogurt transcrit deux pistes (ton micro, le son de l'appel) : environ 0,50 $ par heure de réunion, plus quelques centimes pour le résumé.

## Pistes pour l'intégration dans Alohub

1. **Garder l'app de bureau pour capter le son.** Enregistrer le son d'un appel sans bot passe par l'ordinateur : modules natifs Mac/Windows/Linux dans `app/native`. Une app web seule ne peut pas faire ça. L'app de bureau reste donc le client qui enregistre.
2. **Envoyer les comptes rendus vers Alohub.** Trois options, de la plus simple à la plus intégrée :
   - l'export Markdown déjà présent ;
   - le serveur MCP local de Yogurt, en lecture seule (Réglages → AI apps, `app/src/main/mcp/`) ;
   - un envoi direct vers l'API Alohub à la fin de chaque résumé. Point d'accroche : la file des notes, `app/src/main/notes/`.
3. **Réutiliser `mistral.ts` côté serveur.** Le fichier ne dépend que de `fetch` : on peut reprendre la transcription Voxtral et le résumé Mistral Large tels quels dans le back-end d'Alohub, pour traiter des fichiers audio importés.

## Licence

Le code d'origine est sous licence MIT (Frigade). On doit garder le fichier `LICENSE` et la mention de copyright dans toute copie ou version dérivée. Nos ajouts peuvent rester sous notre nom.

## Suivre les mises à jour de Yogurt

L'historique d'origine est conservé. Pour récupérer les nouvelles versions :

```sh
git remote add upstream https://github.com/FrigadeHQ/yogurt.git
git fetch upstream && git merge upstream/main
```

Nos changements touchent peu de fichiers, donc les fusions devraient rester simples.
