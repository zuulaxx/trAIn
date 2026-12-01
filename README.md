# trAIn — Métro, RER et Transilien en direct

Carte 3D d'Île-de-France qui montre **en temps réel** tous les métros, RER et trains
Transilien, avec leurs couleurs et pictogrammes officiels.

- **Rames 3D réalistes** (three.js), peintes aux couleurs de leur ligne. Chaque mode a son
  propre modèle :
  - métro : caisse arrondie, grand pare-brise, 4 portes par face ;
  - RER : deux niveaux, nez incliné, pantographe ;
  - Transilien : long nez profilé.

  Toutes ont des vitres, des portes, des bogies avec roues, des phares blancs à l'avant et des
  feux rouges à l'arrière. Elles roulent sur le tracé réel de leur ligne et restent visibles
  même en souterrain. Une étiquette au-dessus de chaque rame donne le mode et la ligne. En
  vue éloignée, les trains deviennent de grandes pastilles.
- **Clic sur une gare** : les prochains passages dans les deux sens, pour chaque ligne,
  avec le quai, le code mission (RER) et les retards ou suppressions.
- **Clic sur un train** : toutes les gares qu'il dessert, avec l'heure d'arrivée prévue à
  chacune. Vous pouvez aussi suivre le train sur la carte.
- **Recherche** de gare, de station ou de ligne (« Châtelet », « RER B », « 14 »…).
- Filtres Métro / RER / Train, vue 2D/3D, mode « A+ » (trains et textes agrandis).
- Halo **orange** : retard de 2 minutes ou plus. Halo **rouge** : train à l'arrêt ou ralenti.

## D'où viennent les données ?

| Donnée | Source |
| --- | --- |
| Horaires temps réel (retards, suppressions, quais) | API **PRIM** d'Île-de-France Mobilités, flux *Estimated Timetable* (SIRI) |
| Lignes, couleurs, gares, tracés, temps de parcours | **GTFS** officiel IDFM (open data) → `public/data/network.json` |
| Fond de carte et bâtiments 3D | OpenFreeMap / OpenStreetMap |

### Position des trains : précisions importantes

IDFM **ne publie pas la position GPS** des rames. La position affichée est **calculée** à
partir des heures de passage temps réel. Par exemple, un train parti de A à 12:00:30 et
attendu en B à 12:02:10 est placé entre A et B selon le temps écoulé, avec accélération et
freinage.

- Si un train est retenu, IDFM repousse son heure d'arrivée : sur la carte, le train
  ralentit puis s'arrête. Il ne recule jamais pour une petite correction.
- **RER et Transilien** : IDFM publie de vraies courses, train par train.
- **Métro RATP** : les « courses » publiées mélangent plusieurs rames. L'application
  reconstitue chaque rame en enchaînant les passages annoncés de station en station.
  Au-delà de l'horizon publié par la RATP (environ 10 minutes), les heures sont estimées
  à partir des temps de parcours habituels. Elles sont marquées « ≈ ».
- Les horaires affichés sont **exactement ceux d'IDFM**. L'heure du site est synchronisée
  sur celle du serveur, ce qui évite un décalage dû à une horloge de téléphone mal réglée.
  L'âge des données est toujours visible en haut à droite.

### Quota de l'API PRIM

La clé PRIM gratuite autorise **1000 appels par jour**. Un seul appel renvoie tout le
réseau (≈ 57 Mo, filtré en flux). Le serveur l'appelle :

- toutes les **minutes** aux heures de pointe en semaine (7h–10h et 16h30–20h) ;
- toutes les **2 minutes** le reste de la journée ;
- jamais la nuit, quand le réseau est fermé.

Cela fait ≈ 825 appels un jour de semaine. **Tous les visiteurs partagent le même appel** :
le nombre de visiteurs ne change rien au quota. Pour des mises à jour plus fréquentes,
on peut demander un quota plus élevé à IDFM sur le portail PRIM.

⚠️ N'utilisez pas la même clé pour le serveur local et le site en ligne en même temps,
sinon le quota est consommé deux fois.

## Lancer en local

Prérequis : Node.js 20 ou plus récent, et une clé API PRIM (gratuite sur
[prim.iledefrance-mobilites.fr](https://prim.iledefrance-mobilites.fr)).

```bash
npm install
```

```bash
PRIM_API_KEY=votre_cle npm start
```

Ouvrez ensuite http://localhost:8787. En local, le serveur n'interroge PRIM que si
quelqu'un a ouvert le site dans les 5 dernières minutes.

## Mettre en ligne sur Cloudflare (depuis GitHub)

Le site est un **Cloudflare Worker**. Il sert les pages, appelle PRIM chaque minute
(Cron) et stocke le résultat dans **KV**, partagé par tous les visiteurs. La clé API
reste secrète côté serveur.

> Le traitement du flux IDFM demande ≈ 0,5 s de calcul à chaque appel. Il faut donc
> l'offre **Workers Paid** (5 $/mois) : l'offre gratuite est limitée à 10 ms par exécution.

1. L'espace de stockage KV (`LIVE`) est **créé automatiquement** au premier déploiement :
   il n'y a rien à faire. Le nom du Worker (`name` dans `wrangler.toml`, actuellement `train`)
   doit correspondre à celui du Worker sur Cloudflare.

2. Enregistrez la clé PRIM comme secret :

   ```bash
   npx wrangler secret put PRIM_API_KEY
   ```

3. Déployez :

   ```bash
   npm run cf:deploy
   ```

   Vous pouvez aussi connecter le dépôt GitHub dans le tableau de bord Cloudflare
   (*Workers & Pages → Créer → Importer un dépôt*) : chaque `git push` redéploie alors le site.

4. Les données temps réel apparaissent après la première exécution du Cron, en moins
   d'une minute. Pour vérifier l'état : `https://<votre-worker>/api/status`.

## Fiabilité des tracés

Les tracés GTFS publiés par les opérateurs contiennent parfois des erreurs. Par exemple, le
tracé principal de la ligne 6 repartait d'Étoile vers Nation puis remontait par le nord.
`npm run build:data` contrôle donc **chaque tronçon entre deux gares** par rapport au
**référentiel officiel des tracés ferrés d'IDFM** (jeu de données *traces-du-reseau-ferre-idf*) :

- un tronçon qui s'écarte de plus de 35 m du tracé officiel de sa ligne est remplacé par
  un itinéraire calculé sur ce référentiel (≈ 10 % des tronçons) ;
- les lignes sont dessinées directement avec le tracé officiel, boucles de retournement
  comprises ;
- chaque gare est contrôlée : toutes sont à moins de 150 m du tracé officiel de leurs lignes.

Contrôles effectués (décembre 2026) :
- **Positions des trains** comparées au tracé officiel sur 5 minutes de circulation réelle :
  écart médian 2 m, 99 % à moins de 36 m. Les cas restants sont dans de très grandes gares
  à nombreuses voies.
- **Recoupement indépendant avec OpenStreetMap**, sur 23 866 points répartis dans Paris et
  la proche banlieue : écart médian 1 m, 90 % à moins de 5 m.
- **Index du plan officiel IDFM « Secteur Paris » (janvier 2026)** : toutes les stations de
  métro, RER et train de l'index sont présentes. Les seules absentes sont des arrêts de
  tramway, d'Orlyval et du funiculaire.

## Données du réseau

`public/data/network.json` est généré à partir du GTFS IDFM :

```bash
npm run build:data
```

Le workflow GitHub `.github/workflows/update-network.yml` le régénère chaque lundi et
le commite s'il a changé (nouvelles gares, modifications de tracé…).

## Structure

```
public/            site (HTML/CSS/JS, sans étape de build)
  js/network.js    réseau statique, géométrie, recherche
  js/live.js       moteur temps réel : horaires → positions, prochains passages
  js/models.js     maquettes 3D des rames
  js/main.js       carte MapLibre et interface
src/core/siri.mjs  lecture en flux et compactage du flux PRIM (Node et Workers)
server/server.mjs  serveur Node (local, VPS, Docker…)
worker/index.mjs   Cloudflare Worker (Cron + KV)
scripts/           génération des données du réseau (GTFS)
test/              tests (npm test)
```

## Licences

Code sous licence MIT. Données © Île-de-France Mobilités (Licence Mobilités / ODbL),
fond de carte © OpenStreetMap, OpenFreeMap, OpenMapTiles.
