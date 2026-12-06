# Recorder Pat

Enregistreur rapide en page web (PWA). À ouvrir dans Safari, puis à ajouter sur l’écran d’accueil. Aucun App Store.

Un gros bouton pour enregistrer. Chaque prise est sauvée tout de suite sur l’appareil, classée par date, et envoyée vers Google Drive (dossier configuré, par défaut Studio/Jams) une fois la connexion Google faite. Nom de fichier : YYYY-MM-DD_HHhMM_Jams.m4a.

## Réglage Drive

Dans `config.js` :

- `driveFolderId` : identifiant unique du dossier de destination. Vide au départ : l’app trouve ou crée le dossier à la première connexion. On peut le fixer plus tard sans changer le reste.
- `googleClientId` : identifiant OAuth d’un client Web Google Cloud (API Google Drive activée). Sans cette valeur, l’enregistrement local fonctionne déjà ; l’envoi vers Drive reste en attente.

Origine JavaScript autorisée : l’URL HTTPS du site. URI de redirection : la même URL, avec le slash final.

## Sur iPhone

1. Ouvrir le site dans Safari.
2. Bouton Partage → Sur l’écran d’accueil.
3. Au premier enregistrement, autoriser le micro.

À savoir : l’enregistrement s’arrête si l’écran se verrouille. iOS peut effacer les données d’un site peu utilisé s’il n’est pas ajouté à l’écran d’accueil.
