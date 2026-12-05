# trAIn — Métro, RER, Transilien et grandes lignes en direct

[![Mise à jour du réseau (GTFS IDFM et grandes lignes SNCF)](https://github.com/zuulaxx/trAIn/actions/workflows/update-network.yml/badge.svg)](https://github.com/zuulaxx/trAIn/actions/workflows/update-network.yml)

Carte 3D d'Île-de-France qui montre **en temps réel** tous les métros, RER et trains
Transilien, avec leurs couleurs et pictogrammes officiels, ainsi que **tous les trains
grandes lignes qui partent de Paris ou y arrivent** (TGV INOUI, OUIGO, Intercités, TER),
partout en France.

- **Rames 3D réalistes** (three.js), peintes aux couleurs de leur ligne. Chaque mode a son
  propre modèle :
  - métro : caisse arrondie, grand pare-brise, 4 portes par face ;
  - RER : deux niveaux, nez incliné, pantographe ;
  - Transilien : long nez profilé.

  Toutes ont des vitres, des portes, des bogies avec roues, des phares blancs à l'avant et des
  feux rouges à l'arrière. Elles roulent sur le tracé réel de leur ligne et restent visibles
  même en souterrain. Une étiquette au-dessus de chaque rame donne le mode et la ligne. En
  vue éloignée, les trains deviennent de grandes pastilles.
- **Taille réelle, la même à tous les zooms** : en vue 3D, rames, stations, viaducs et
  écart entre les voies suivent la carte, comme les immeubles (rien ne grossit quand on
  dézoome). Longueur réelle (une rame tient dans son quai réel), largeur ×2,2 pour qu'une
  rame reste visible vue de dessus, hauteur ×1,6 pour qu'elle tienne dans son tunnel.
- **Clic sur une gare** : les prochains passages dans les deux sens, pour chaque ligne,
  avec le quai, le code mission (RER) et les retards ou suppressions.
- **Clic sur un train** : toutes les gares qu'il dessert, avec l'heure d'arrivée prévue à
  chacune. Vous pouvez aussi suivre le train sur la carte.
- **Recherche** de gare, de station ou de ligne (« Châtelet », « RER B », « 14 »…).
- Filtres Métro / RER / Train, vue 2D/3D.
- Halo **orange** : retard de 2 minutes ou plus. Halo **rouge** : train à l'arrêt ou ralenti.

### Interface « Liquid Glass », sur ordinateur, tablette et mobile

L'interface s'inspire du style « Liquid Glass » d'Apple. La carte et les rames 3D ne
changent pas.

- **Verre translucide et flouté** : barres et panneaux flottent au-dessus de la carte,
  avec des formes en capsule et des reflets sur les bords.
- **Thème clair ou sombre** selon le réglage de l'appareil.
- **Lisibilité** : les fiches, la recherche et la liste des lignes sont presque opaques,
  pour que la carte ne transparaisse pas sous le texte. Sur la carte, les pastilles des
  trains restent petites en vue d'ensemble et les noms des gares passent au-dessus. Dans
  les grandes gares, rien ne se chevauche : les étiquettes des rames d'abord, puis les noms
  des gares, puis les destinations des trains (retirées en premier s'il manque de place).
- **Fluidité** : les trains sont recalculés d'autant moins souvent que la carte est
  dézoomée (jamais plus d'un demi-pixel de mouvement entre deux mises à jour) ; la mémoire
  graphique des plaques de stations est bornée (survol de tout Paris sur iPhone).
- **Coupure de réseau** : message clair en français (« pas de connexion internet »,
  « serveur indisponible ») et nouvel essai automatique, y compris au lancement.
- **En haut** : la recherche, l'heure et l'âge des données (pastille verte si elles sont
  fraîches, orange si elles sont anciennes).
- **En bas** : les filtres Métro / RER / Train / Grandes lignes, dans une barre flottante.
- **À droite** : les outils 3D et Lignes, dans une capsule verticale.
- **Ordinateur et tablette** : la fiche d'une gare ou d'un train s'ouvre dans un panneau
  latéral. La caméra centre ce que vous regardez dans la partie de la carte qui reste
  visible.
- **Mobile** : la fiche s'ouvre dans une feuille glissante, comme sur iPhone.
  - Tirez la poignée vers le haut pour l'afficher en plein écran, vers le bas pour la
    réduire à son titre (nom du train et trajet) et mieux voir la carte : glisser ne
    ferme jamais la fiche et **le suivi du train continue**. Seul le bouton × la ferme.
    Le compteur de vitesse réapparaît alors juste au-dessus de la fiche. Un appui sur la
    poignée l'agrandit d'un cran (titre → mi-hauteur → plein écran).
  - Trois niveaux d'arrêt seulement : au lâcher, la fiche glisse jusqu'au niveau le plus
    proche (ou le suivant après un geste rapide), jamais n'importe où. Les niveaux « titre »
    et « mi-hauteur » s'arrêtent juste sous un bloc entier (titre, carte, arrêt de la
    liste) : pas de texte coupé en deux. S'il reste du contenu plus bas, un léger fondu
    l'indique. L'en-tête de la fiche se tire comme la poignée.
  - Le train suivi reste visible au-dessus de la feuille.
  - Téléphone en paysage : la fiche s'ouvre dans un panneau latéral.
- **Ergonomie et accessibilité** :
  - zones tactiles d'au moins 44 px ;
  - prise en compte des encoches et de la barre d'accueil des téléphones ;
  - textes de 16 px minimum dans la recherche (pas de zoom automatique sur iOS) ;
  - respect des réglages « réduire la transparence », « augmenter le contraste » et
    « réduire les animations ».

### Votre position sur la carte

Dès que la localisation est activée (bouton flèche, compteur de vitesse, ou à bord d'un
train), votre position s'affiche comme dans Google Maps ou Plans :

- **point bleu** à l'endroit où vous êtes ;
- **cercle de précision** autour : la zone où vous vous trouvez à coup sûr. Quand la
  position est imprécise (à l'intérieur, par le Wi-Fi), le cercle est plus large et plus
  clair, et le point plus pâle ;
- **cône de direction** : vers où vous allez quand vous vous déplacez (cap du GPS), vers où
  vous tenez le téléphone à l'arrêt (boussole ; sur iPhone, l'accès à l'orientation est
  demandé au premier appui). Plus large si la boussole est imprécise ;
- **à bord d'un train, le point reste votre vraie position GPS** : il n'est jamais
  déplacé sur le train (c'est le train qui est recalé d'après votre GPS, jusqu'à ±150 m
  de précision). Seulement sans aucun relevé depuis une minute (souterrain), un **point
  gris** montre la position estimée du train d'après le temps réel.

### Compteur de vitesse

En bas de l'écran (ordinateur et téléphone), un compteur donne la **vitesse réelle de
déplacement** en km/h : à pied, à vélo, en voiture, en train, en métro aérien. Toucher
pour l'activer (la localisation est demandée), toucher à nouveau pour l'arrêter.

- **Source : la vitesse « Doppler » mesurée par la puce GPS**, pas les positions
  successives. Elle vient du décalage de fréquence des signaux des satellites et est
  précise à environ 0,5 km/h. Un filtre (vitesse et accélération) réduit son bruit sans
  retard quand le train accélère ou freine ; une valeur aberrante isolée est écartée.
- **Précision affichée** (« GPS ±1 km/h ») ; la vitesse GPS est utilisée quand elle est
  sûre à 3 km/h près.
- **À bord d'un train** : la caisse métallique et les vitres dégradent la *position*
  (souvent annoncée à ±50 à 150 m), pas la vitesse Doppler. Un relevé qui porte une vitesse
  GPS est donc gardé jusqu'à ±300 m de précision de position (un téléphone sans
  satellites, position par le Wi-Fi seul, ne donne pas de vitesse du tout). Sur des trajets simulés avec le bruit d'un GPS de téléphone
  (marche, vélo, RER qui accélère jusqu'à 90 km/h, métro aérien qui s'arrête en station,
  train qui freine) : erreur sous 1,2 km/h dans 95 % des cas (`test/speed.test.mjs`).
- **À l'arrêt : 0 km/h** (le bruit du GPS ne fait pas croire à un déplacement).
- **Toujours une vitesse, même sans vitesse GPS** (GPS pas encore calé, intérieur,
  position par le Wi-Fi ou les antennes, métro souterrain) : elle est alors marquée « ≈ »
  et le compteur dit d'où elle vient :
  - « Positions ±5 km/h » : calculée d'après les positions successives (droite des
    moindres carrés sur 15 à 60 s, pondérée par la précision de chaque relevé, corrigée du
    bruit pour qu'une position qui tremble ne fasse pas croire à un déplacement) ; moins
    précise que le GPS, surtout quand le train freine ou accélère ;
  - « Aucun déplacement détecté » (≈ 0) : la position ne change pas (l'iPhone n'envoie
    plus rien tant qu'on ne bouge pas) ;
  - « Vitesse du train (temps réel) » : à bord d'un train suivi, quand les positions sont
    trop imprécises ou absentes (souterrain) ;
  - « Dernière vitesse connue », grisée, quand plus aucune position n'arrive.
- **« Position exacte » désactivée** (iPhone : position à plusieurs kilomètres, toujours la
  même) : un message l'explique une fois, au bout de 20 s (Réglages › Confidentialité et
  sécurité › Service de localisation › Sites web Safari › « Position exacte »). Une
  position à quelques centaines de mètres n'est pas ce cas : c'est le Wi-Fi ou les antennes
  (intérieur, GPS pas encore calé), avec le réglage bien activé.

### Version du site

Toucher le logo en haut à gauche affiche le nom du site, sa **version** et la **date et
l'heure de la dernière mise à jour du site**. Le numéro de version est celui de la
dernière pull request fusionnée sur `main`, la date celle de sa fusion. Le fichier
`public/version.json` est écrit à chaque déploiement Cloudflare par `scripts/version.mjs`
(commande `[build]` de `wrangler.toml`, API GitHub puis historique git). Les mises à jour
quotidiennes des données (GitHub Actions) et le temps réel RATP/SNCF ne changent pas la
version : leur état reste affiché en haut à droite.

### Sur l'écran d'accueil du téléphone

trAIn s'installe comme une application, avec son icône :

- **iPhone / iPad** (Safari) : bouton Partager → « Sur l'écran d'accueil » ;
- **Android** (Chrome) : menu ⋮ → « Installer l'application » (ou « Ajouter à l'écran
  d'accueil ») ;
- **ordinateur** (Chrome, Edge) : icône d'installation dans la barre d'adresse.

L'application s'ouvre en plein écran, sans barre d'adresse ; l'interface respecte
l'encoche et la barre d'accueil de l'iPhone. Elle reste toujours à jour : pas de copie
hors ligne (les données sont du temps réel), chaque ouverture charge la dernière version.

### Grandes lignes (comme dans SNCF Connect)

- **Trains affichés** : TGV INOUI, OUIGO (grande vitesse et Train Classique), TGV Lyria,
  ICE, Intercités, Intercités de nuit et TER (Mobigo, Rémi, Nomad, Fluo, TER Hauts-de-France…) qui
  **partent d'une gare parisienne ou y arrivent** (Nord, Est, Lyon, Bercy, Austerlitz,
  Montparnasse, Saint-Lazare). Exemple : le Mobigo Paris-Bercy → Laroche-Migennes, ou
  Paris-Bercy → Lyon Part-Dieu avec ses 17 arrêts intermédiaires.
  Les trains qui sortent de France (Lyria vers la Suisse, ICE et TGV vers l'Allemagne,
  TGV vers le Luxembourg, l'Italie, l'Espagne…) sont affichés sur leur parcours en
  France, avec leur vraie destination (« → Zürich HB ») ; la fiche indique leur dernier
  arrêt en France. Les autres trains régionaux ne sont pas affichés, pour ne pas
  surcharger la carte.
- **Position en direct** sur le tracé réel des voies, dans toute la France (dézoomez).
- **Clic sur un train** :
  - heures de départ et d'arrivée, avec le retard ;
  - **voie de départ et voie d'arrivée** dès que la SNCF les publie (en général
    20 minutes avant le départ) ;
  - toutes les gares desservies, avec la voie et la durée d'arrêt ;
  - la **maquette 3D et la vue de profil** du train. Par exemple : TGV Duplex
    (2 motrices + 8 voitures) ou deux rames attelées (4 motrices), locomotive et voitures
    Corail, automotrice Regiolis ou Regio 2N aux couleurs de la région.
- **Retards comme dans SNCF Connect** : nouvelle heure en orange, heure prévue barrée,
  retard à chaque arrêt. Un résumé indique le retard au départ et à l'arrivée, par exemple
  « Parti avec 10 min de retard · arrivée prévue avec 5 min de retard · Rattrape 5 min ».
  Les arrêts ajoutés ou supprimés et les changements de terminus ou d'origine sont signalés
  (« Terminus modifié : Dijon au lieu de Lyon »).
- **Motif de chaque retard** et informations voyageurs publiés par la SNCF : rame
  réutilisée, ralentissement pour garder la distance de sécurité, personnes sur les voies,
  panne, travaux, forte affluence, voitures hors quai…
- **Trajet précédent de la rame** quand la SNCF indique que la rame a été retardée sur son
  trajet précédent. C'est une déduction, voir plus bas.
- **Voir le trajet** : le parcours du train passe en surbrillance (halo, tirets animés dans
  le sens de la marche, partie déjà parcourue en gris, gares avec leur heure) et le reste
  de la carte s'estompe.
- **Suivre ce train** : la caméra zoome sur le train en vue 3D, le suit et met son trajet
  en surbrillance. Un train qui n'est pas encore en gare (ou déjà arrivé) ne peut pas
  être suivi : un message l'explique.
- **Clic sur une gare** (ou sur une gare parisienne IDFM) : tableau des départs et
  arrivées grandes lignes, avec la voie et le motif des retards.
- **Recherche** d'une gare (« Dijon », « Lyon Part Dieu ») ou d'un numéro de train
  (« 6616 », « 891151 »).
- Filtre « Grandes lignes » pour les masquer.

## D'où viennent les données ?

| Donnée | Source |
| --- | --- |
| Horaires temps réel (retards, suppressions, quais) | API **PRIM** d'Île-de-France Mobilités, flux *Estimated Timetable* (SIRI) |
| Lignes, couleurs, gares, tracés, temps de parcours | **GTFS** officiel IDFM (open data) → `public/data/network.json` |
| Grandes lignes : horaires, gares desservies | **GTFS SNCF** (open data, TGV / Intercités / TER) → `data/sncf-horaires.json` |
| Grandes lignes : retards, suppressions, **voies** | **Temps réel SNCF**, flux *SIRI Lite Estimated Timetable* (open data, sans clé), via transport.data.gouv.fr |
| Grandes lignes : **motifs des retards**, informations voyageurs | **Situations SNCF**, flux *SIRI Lite Situation Exchange* (open data, sans clé) |
| Grandes lignes : tracé des voies dans toute la France | **SNCF Réseau** : formes des lignes du Réseau Ferré National, lignes à grande vitesse, liste des gares → `public/data/france.json` |
| Fond de carte et bâtiments 3D | OpenFreeMap / OpenStreetMap |
| Relief (altitude du sol) | **Mapterhorn** (IGN RGE ALTI en France, Copernicus GLO-30 ailleurs) |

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
- **Arrêts en station** : pour le métro, IDFM ne donne qu'une heure de passage par station
  (arrivée = départ). L'application y ajoute une durée d'arrêt réaliste (25 s, 35 s dans les
  grandes correspondances ; 40 s pour le RER et le Transilien), centrée sur l'heure annoncée.
  Une rame encore à quai reste listée « À quai » dans les prochains passages, même si
  l'heure annoncée est dépassée de quelques secondes.
- **Pas de superposition** : deux trains ne peuvent pas occuper le même endroit d'une voie.
  Si les heures annoncées le laissent croire (données bruitées), le train suivant est retenu
  derrière le précédent, avant la station, comme le ferait la signalisation.
- **Deux voies par ligne** : chaque ligne est dessinée avec ses deux voies parallèles, une
  par sens. Les rames roulent à droite sur le réseau RATP (métro, RER A et B dans Paris) et
  à gauche sur le réseau SNCF, comme dans la réalité. L'écart entre les voies est élargi
  comme les rames (×2,2, le même à tous les zooms), pour que deux trains qui se croisent
  restent bien distincts.
- **Signaux réels** : le flux IDFM contient, pour une partie des passages, des observations
  de la signalisation : « Métro à l'approche », « Métro à quai », « arrivé » (RER, Transilien).
  Elles sont précises à quelques secondes et servent de point d'ancrage à la position.
- **Heures du métro lissées** : les heures RATP sont arrondies à la minute. Pour chaque rame,
  les heures annoncées de station en station sont combinées avec les temps de parcours
  habituels (filtre de Kalman avec lissage arrière) : les erreurs d'arrondi se compensent.
  Réglages mesurés sur les données réelles (écart moyen résiduel ≈ 3 s).
- **Zone certaine** : quand on sélectionne un train (métro, RER, Transilien, grandes
  lignes), un cercle semi-transparent de la couleur de sa ligne montre la zone où il se
  trouve à coup sûr. Son rayon vient de l'erreur estimée de la position (précision des
  heures annoncées, âge de l'information, arrêt imprévu), doublée pour couvrir les cas
  défavorables. Il est borné pour rester utile : 40 à 450 m pour un métro, 70 à 900 m
  pour un RER ou un Transilien, jusqu'à 2,5 km pour un TGV. La fiche du train indique ce
  rayon, l'âge de l'information et si un signal réel a été reçu.
- **Limite** : il n'existe pas de position GPS publique des métros et RER. IDFM publie une
  nouvelle version de ses données toutes les 2 minutes : le site la reçoit environ 30 s
  après sa publication. Un arrêt imprévu n'est donc visible qu'à la version suivante
  (les données ont entre 30 s et 2 min 40 d'ancienneté, ≈ 1 min 30 en moyenne).

### Statistiques de circulation

En bas à gauche (au-dessus des filtres sur mobile), un petit widget compte les trains
en circulation à l'instant : total, métros, RER, Transilien et grandes lignes. Un appui
ouvre la fiche « En circulation » :
- nombre de trains par mode, puis par ligne (barres, avec le nombre de trains en retard) ;
- ponctualité des RER et Transilien : à l'heure, en retard (plus de 2 min), à l'arrêt ou
  ralentis. Le métro n'a pas d'horaire théorique, il n'y a donc pas de retard mesurable ;
- grandes lignes par catégorie (TGV et OUIGO, Lyria et ICE, Intercités, TER) et trains
  en retard de plus de 5 min.

Les fiches donnent aussi des chiffres sur ce qu'on regarde :
- **ligne** : trains en circulation, à l'heure, en retard, à l'arrêt (métro : à quai,
  entre deux stations), retard moyen, fréquence au milieu de la ligne dans chaque sens,
  trains par destination, et sur la liste des gares les trains à quai (●) et en
  approche (○) ;
- **station** : trains à quai, passages annoncés dans les 10 min, trains en circulation
  sur ses lignes, et pour chaque direction la fréquence (« toutes les 3 min ») ;
- **gare grandes lignes** : départs et arrivées dans l'heure, trains à quai, en retard.

On compte les trains tels qu'ils sont dessinés : une rame qui attend au terminus n'est
comptée qu'une fois, deux TGV couplés forment un seul train. La fréquence est calculée
sur les prochains passages annoncés (l'horizon des données IDFM est court, parfois deux
ou trois passages pour le métro), et non en comptant les passages de l'heure, qui
seraient sous-estimés.

### Me localiser et « vous êtes à bord »

Le bouton flèche (en haut à droite) affiche votre position en direct (point bleu, avec
sa précision). Un deuxième appui arrête la localisation ; si la carte a été déplacée, il
la recentre d'abord.

Quand vous montez dans un train, le site le reconnaît tout seul, centre la carte sur lui
et le suit. La fiche du train indique le prochain arrêt, le terminus et d'où vient la
position :

- **Reconnaissance** : toutes les 3 s, votre position est comparée aux trains proches.
  Un train est retenu si vous êtes sur sa voie (ce qui distingue les lignes), dans son
  sens de marche (d'après votre déplacement), et assez près de sa position estimée
  (ce qui distingue deux trains de la même ligne). Il faut que cela dure 5 mesures de
  suite (environ 15 s) et que vous ayez roulé au moins 120 m. Quelqu'un qui attend sur
  un quai n'est donc pas « à bord ».
- **Horaires faux** : si aucun train ne colle à sa position estimée (retard non publié,
  données en retard), le train le plus proche sur la même voie et dans le même sens est
  retenu après davantage de mesures (environ 25 s et 300 m). Sa position est alors
  recalée sur votre GPS et l'écart est indiqué.
- **Votre GPS corrige la carte** : une fois à bord, le train est placé à votre position,
  ramenée sur la voie, au lieu de sa position calculée d'après les horaires. C'est la
  seule position sûre : si le train estimé de derrière (ou de devant) le chevauche, c'est
  lui qui s'écarte (il recule ou avance), jamais le vôtre. Cette correction n'est visible
  que sur votre téléphone : les autres utilisateurs voient la position estimée.
- **Doute** : quand les horaires sont décalés, le train de devant et celui de derrière
  peuvent tous deux coller à votre trajet. Le plus proche est retenu, mais la fiche
  l'indique (« Pas sûr à 100 % ») et propose l'autre en un appui. À un embranchement, si
  le train retenu part sur l'autre branche alors que vous continuez, le site corrige
  tout seul (« Correction : vous êtes en fait à bord du… »).
- **Sous terre, sans GPS** : le train reste suivi, avec sa position estimée (point gris).
  L'écart constaté avec le GPS avant la perte du signal est conservé.
- **Descente** : si de bonnes positions GPS vous placent durablement hors du train
  (environ 15 s), le suivi s'arrête. Si vous êtes monté dans un autre train, il est
  repris (correspondance).
- **Bouton « Je suis à bord »** : dans la fiche d'un train, quand la localisation est
  active. Il sert surtout dans le métro, où le GPS ne capte pas et où le train ne peut
  pas être reconnu automatiquement. Appuyer de nouveau indique que vous n'y êtes plus.

La position n'est utilisée que dans votre navigateur : elle n'est ni envoyée au serveur
ni enregistrée.

### Relief : collines, vallées, montagnes

La carte n'est plus plate : le **relief réel** est dessiné dans toute la France (buttes de
Montmartre et de Belleville, Mont Valérien, vallée de la Seine, vallées et collines de
Bourgogne, Jura, Alpes, Massif central…).

- **Données** : Mapterhorn (tuiles d'altitude ouvertes, sans clé), qui reprend en France le
  RGE ALTI de l'IGN. C'est le **sol nu** : une rue haussmannienne est à son altitude réelle,
  pas au sommet des toits.
- **En 3D** (carte inclinée), le sol monte et descend ; en vue d'ensemble il est un peu
  exagéré (×1,5) pour que les vallées se lisent, puis **relief réel (×1) de près**, dès que
  les immeubles 3D apparaissent (zoom 13,5).
- **Ombrage** très discret sous les rues et les bâtiments : les pentes se lisent aussi en vue
  de dessus, sans charger la carte.
- **Tout est posé sur le sol** :
  - les rues, les tracés au sol, les gares et les noms suivent le relief ;
  - les immeubles 3D sont posés à l'altitude du centre de leur emprise, murs prolongés
    sous terre côté pente : ils ne flottent pas et ne s'enfoncent pas ;
  - les voies en relief, les rames (métro, RER, Transilien, grandes lignes) et les stations
    3D prennent l'altitude du sol telle que la carte la dessine ;
  - un **tunnel** passe sous la colline, à sa profondeur sous le sol ;
  - un **viaduc** ou un pont reste **à niveau** d'une culée à l'autre au-dessus d'une vallée
    ou d'une rivière, ses piliers descendant jusqu'au fond (Bir-Hakeim au-dessus de la
    Seine), au lieu de plonger dans le creux.
- Grandes lignes hors d'Île-de-France : leurs tracés n'ont pas d'altitude propre (pas de
  données de tunnel) ; voie et train suivent le sol, y compris au-dessus d'un tunnel de
  montagne.

### Voies en relief : souterrain et viaduc

En vue 3D (à partir du zoom 14,5), chaque ligne est posée à sa **hauteur réelle** :

- les tunnels, viaducs et niveaux (« layer », « level ») viennent d'OpenStreetMap ; chaque
  tracé reçoit un profil d'altitude, lissé aux entrées de tunnel (`npm run build:data`) ;
- les portions souterraines et sur viaduc sont dessinées en relief, avec leurs deux voies,
  uniquement à leur niveau (rien au sol ni entre la voie et le sol, pour ne pas surcharger) ;
- **lecture comme sur une vue aérienne** (Google Maps) : sur un viaduc ou un pont, la voie
  et les gares sont à leur hauteur sur leurs piliers ; à l'entrée d'un tunnel, la voie
  descend dans une **tranchée** bordée de murs de béton puis passe sous la **tête du
  tunnel** (piédroits et linteau) ; au-delà, en souterrain, la voie et les stations sont
  **vues à travers le sol** : plus claires et translucides, les rames restent pleines.
  Exemple : ligne 6 à Bercy, du viaduc du pont de Bercy au tunnel, station Bercy
  souterraine. Valable pour toutes les lignes (environ 200 entrées de tunnel) : la voie
  descend dans la tranchée **avant** l'entrée OSM du tunnel et y entre déjà à ≈ 6 m sous
  le sol, comme en réalité ; une tranchée ouverte (Pantin, RER C le long de la Seine) reste
  une tranchée, sans tête de tunnel ; une voie qui oscille autour de −6 m n'a pas une tête
  de tunnel à chaque passage. L'audit vérifie chaque entrée (tunnel OSM côté souterrain,
  pas de descente en plein tunnel) et le niveau de chaque quai d'après OSM ;
- une station entre un tunnel et un viaduc prend le niveau qu'OSM donne à son quai (ligne 6
  à Bercy : souterraine, la descente se fait juste après le pont, à 8 % au plus) ; si son
  quai n'est pas en tunnel, celui du viaduc (Passy) ;
- tracés contrôlés sur tout le réseau : pas de décrochement ni de courbe plus serrée que
  ce qu'un train peut prendre (lissage au-delà de 60 m de rayon en métro, 150 m en train),
  pente limitée à 4 % (les changements de niveau deviennent des rampes) ;
- les rames roulent sur leur voie, à la bonne profondeur, et s'inclinent dans les rampes.
  Une ligne passe au-dessus ou au-dessous d'une autre comme dans la réalité (par exemple
  le RER B sous le RER C et la ligne 4 à Saint-Michel, la ligne 11 sous les lignes 3, 5, 8
  et 9 à République) ;
- **viaducs à leur hauteur réelle**, à la même échelle que les immeubles 3D de la carte :
  les voies en hauteur reposent sur un tablier et des piliers jusqu'au sol (coupés à
  l'entrée des tunnels), et les stations aériennes (Glacière, Corvisart, Chevaleret…)
  sur une dalle, une poutre de rive et des piliers. Aucune voie ne flotte dans le vide ;
- **profondeur réelle sous le sol**, selon la ligne : métro construit juste sous la
  chaussée ≈ 8 à 15 m (Châtelet, République, Étoile), ligne 14 et RER A ≈ 28 m, RER B et
  D ≈ 23 à 25 m à Châtelet, RER E ≈ 35 m (Haussmann, Magenta), RER C en tranchée couverte
  le long de la Seine ≈ 6 à 8 m. Les niveaux OSM (layer / level) donnent l'ordre des
  lignes (2 m de plus par niveau), dans la limite d'une profondeur maximale par ligne :
  on se repère sur la carte comme dans la réalité ;
- **croisements** : deux lignes qui se croisent sont toujours à des niveaux nettement
  différents (6,5 m entre les rails), dans l'ordre donné par OSM : la ligne du dessous
  descend en tunnel (ligne 11 sous la ligne 1 à Hôtel de Ville), un viaduc monte au-dessus
  d'une voie au sol, avec des rampes de 4 %. Voies communes (RER B et D) et croisements à
  niveau au sol inchangés. À Châtelet : ligne 1 à 10 m, 4 à 12 m, 11 à 14 m, 7 à 20 m,
  14 et RER A à 28 m, RER D à 25 m ;
- **rampes réalistes** (4 % au plus) : une voie ne descend qu'une fois entrée dans son
  tunnel, un viaduc garde sa hauteur jusqu'au bout et la rampe se fait sur le remblai
  d'accès ; une voie basse (moins de 4,5 m) repose sur un remblai, plus haut sur des
  piliers. Un tunnel qui débouche directement sur un viaduc (ligne 6 à Passy et à
  Pasteur, à flanc de colline) remonte dans le tunnel : le viaduc de Bir-Hakeim reste à sa
  hauteur sur toute la traversée de la Seine. OSM « level < 0 » sans tunnel ni couche
  négative est une **tranchée** (≈ 6 m sous la rue : faisceau de Paris-Est à Pantin, RER C
  le long de la Seine, gares de La Défense), pas un tunnel à la profondeur de la ligne ;
- **voies continues** : deux tronçons qui se rejoignent (gare, bifurcation) sont à la même
  hauteur au raccord, et deux tracés qui passent sur la même voie (à moins de 2 m,
  parallèles) sont à la même hauteur, rejointe par des rampes de 4 % au plus. Les
  corrections de croisements, de quais et de raccords sont répétées jusqu'à ce que tout
  soit raccordé (plus de « marche » de 2 à 10 m en plein tunnel, ni de rails en double) ;
- **trains directs** (sans arrêt entre deux gares desservies par les omnibus) : dessinés
  sur les voies des omnibus, tracé identique (RER D direct Gare de Lyon → Juvisy, qui
  passait par Austerlitz sur les voies du RER C ; RER B Le Guichet → Massy) ;
- **contrôle de toutes les lignes** (`npm run audit:3d`, après `npm run build:data`) :
  chaque tracé (point tous les 10 m) est comparé aux voies OSM (portion en l'air sans
  pont, souterraine sans tunnel, viaduc ou tunnel ignorés), chaque croisement entre deux
  lignes (écart vertical suffisant) et chaque station à sa hauteur attendue (stations
  aériennes du métro). Continuité : raccords sans marche, même voie à une seule hauteur,
  tronçons d'une ligne au même point dans chaque gare, trajets des trains sur des rails
  dessinés. Résultat : 99,7 % des 2 019 km dessinés conformes, les 923 stations à la
  bonne hauteur, aucun raccord coupé ni gare non raccordée ; les écarts restants sont des
  rampes de remblai un peu plus longues que prévu et quelques bifurcations où deux voies
  parallèles se séparent par un saut-de-mouton ;
- l'étiquette et la zone de clic d'une rame souterraine suivent la rame dessinée, même
  carte inclinée ;
- **raccords en gare** : les tronçons se rejoignent sur la voie réelle, au milieu du quai
  réel quand OpenStreetMap le connaît (environ 600 arrêts), sinon au plus près du point
  de la gare. Un tronçon qui partait d'un autre quai (ancien point d'arrêt GTFS : RER E à
  La Défense, RER B à Massy-Palaiseau sur les voies du RER C) est recoupé sur la bonne
  voie ; les arrêts aux deux bouts d'un long quai sont reliés (RER A à Auber). Plus d'« éperon » vers le centre de la station, ni de rame qui pivote à
  quai ; l'altitude est continue d'un tronçon à l'autre ;
- **stations en 3D** : à l'emplacement et à la profondeur exacts, **droites et
  horizontales** sur toute la longueur du quai (longueur OSM, sinon 75 m pour le métro,
  90 m lignes 1 et 4, 120 m ligne 14, 225 m RER). Les courbes et les pentes commencent
  après le quai, comme en réalité. Modèle type parisien : quais latéraux en pierre claire
  avec bande de vigilance, voûte elliptique carrelée de blanc (translucide), rampe
  lumineuse, plaques bleues au nom de la station, sièges orange ; marquise vitrée sur
  viaduc, abris en surface. OSM donne l'emplacement des quais, pas l'aménagement ni le
  décor de chaque station ;
- **pôles de correspondance** (Châtelet - Les Halles, Gare du Nord, Nation…) : les
  maquettes étant élargies pour rester lisibles, chaque station tient compte de ses
  voisines. Des lignes aux voies communes ou très proches (RER B et D, ou A et B/D en
  vue éloignée) partagent une seule salle qui englobe leurs voies ; une station voisine
  au même niveau arrête la station à mi-distance ; sous une ligne qui passe au-dessus, la
  voûte est abaissée (ou supprimée). Quelques croisements restent imparfaits là où
  OpenStreetMap place deux lignes au même niveau (Belleville, Denfert-Rochereau) ;
- **vue de dessus** : les rames et voies souterraines restent visibles en 2D.

### Grandes lignes : précisions

- **Position** : la SNCF ne publie pas non plus la position GPS de ses trains. Le site la
  calcule à partir des horaires et des retards annoncés. Quand le retard annoncé à l'arrêt
  suivant dépasse celui du départ (« départ à l'heure, arrivée +10 min »), le train est en
  fait parti en retard : le départ est décalé d'autant, au lieu d'afficher un train parti à
  l'heure et en avance sur sa position réelle. Entre deux arrêts, le train
  accélère, roule à vitesse de croisière puis freine. Un TGV roule environ deux fois plus
  vite sur ligne à grande vitesse que sur ligne classique : la progression en tient compte.
- **Itinéraire** : le trajet entre deux gares suit le tracé réel des voies du Réseau Ferré
  National. Les TGV empruntent les lignes à grande vitesse ; les autres trains les évitent.
  Contrôle : Paris → Lyon 427 km, Paris → Strasbourg 439 km, Paris → Bordeaux 537 km,
  Paris-Bercy → Sens 112 km. Là où les tracés publiés ont un trou, le trajet est une ligne
  droite (2 tronçons sur 1 466). Les petits crochets de raccord entre le point d'une gare
  et les voies (185 tronçons, Paris Gare de Lyon) sont retirés : un train à quai n'est plus
  plié en équerre.
- **Voie à quai** : un train à quai est posé sur la voie annoncée par la SNCF (Paris Bercy
  voie S, Gare de Lyon voie K, Saint-Lazare voie 22…), d'après les voies d'OpenStreetMap
  (`railway:track_ref`, 60 gares d'Île-de-France, `public/data/voies.json`). Au départ il
  suit sa voie jusqu'au raccord avec son trajet, à l'arrivée il rejoint sa voie de même.
  Sans voie annoncée (ou inconnue d'OSM : « Hall 1 », numérotation différente), les
  trains à quai d'une même gare sont dessinés côte à côte.
- **Sens de circulation** : à gauche, comme sur tout le réseau français, et à droite en
  Alsace-Moselle.
- **Temps réel** : le flux SNCF est renouvelé toutes les ≈ 95 s. Le serveur le récupère
  dès qu'une nouvelle version est disponible (4 à 6 s après, mesuré), et le site
  l'interroge au moment où la version suivante doit arriver. Les messages voyageurs sont
  relus toutes les 3 min. Un train sans information temps réel est
  placé d'après son horaire prévu, et sa fiche l'indique.
- **Motifs et messages** : publiés par la SNCF pour chaque numéro de train, sans date. Un
  message qui cite des gares (« à MARSEILLE », « entre POITIERS et ANGOULÊME ») dont aucune
  n'est desservie par le train ne lui est pas attribué : c'est un autre train de même
  numéro.
- **Trajet précédent de la rame** : l'enchaînement des rames (quelle rame assure quel
  trajet) **n'est pas publié en données ouvertes**. SNCF Connect l'affiche grâce à une
  source interne. Quand la SNCF indique « le matériel… a été retardé sur son précédent
  trajet à PARIS GARE DE LYON », le site retient le train de même catégorie arrivé juste
  avant dans cette gare : son retard à l'arrivée plus le temps de retournement doit
  correspondre au départ retardé. Il est affiché comme « probable », et la recherche
  continue sur plusieurs trajets si ce train a lui-même été retardé par une réutilisation.
  Seuls les trajets qui desservent Paris peuvent être retrouvés. Le serveur garde en
  mémoire le temps réel de la journée : un train arrivé disparaît du flux SNCF, mais son
  retard reste connu.
- **Composition** : la composition exacte du jour (modèle, nombre de voitures et de
  places) n'est **pas publiée en données ouvertes**. SNCF Connect l'affiche grâce à une
  source interne de la SNCF, non accessible. Le site ne l'invente pas : il indique
  seulement le **nombre de rames**, et le dessin du train est indicatif.
  **Rames attelées** (unité multiple) : chaque rame a son propre numéro ; deux rames (ou
  plus) qui quittent une gare à la même heure et arrivent ensemble à la suivante sont
  attelées, que ce soit au départ de Paris ou en cours de route. Elles sont dessinées
  attelées en 3D (2 rames, 3 rames…) sur la partie commune du trajet. Limite : deux rames
  attelées sous un seul numéro ne sont pas repérables.

### Quota de l'API PRIM

La clé PRIM gratuite autorise **1000 appels par jour**. Un seul appel renvoie tout le
réseau (≈ 10 Mo, filtré en flux ; `LineRef=ALL`, sans quoi PRIM répond une liste vide).

IDFM ne régénère ce flux que **toutes les 2 minutes**, aux minutes paires (il est servi
≈ 15 s plus tard) : l'appeler entre deux régénérations renvoie exactement les mêmes données.
Le serveur l'appelle donc **juste après chaque régénération** (16 s après la minute paire),
réessaie 5 s plus tard si la nouvelle version n'est pas encore servie, et jamais la nuit,
quand le réseau est fermé. Cela fait au plus ≈ 650 appels par jour. Si le quota restant
(indiqué par IDFM à chaque appel) ne suffit plus, il ne prend qu'une version sur deux.
Un appel bloqué est abandonné au bout de 60 s. **Tous les visiteurs partagent le même appel** :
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

## Mettre en ligne gratuitement : Cloudflare + Render

Le site utilise deux services gratuits :

```
Visiteurs ──► Cloudflare Worker (gratuit)  ──►  Serveur temps réel sur Render (gratuit)  ──►  API PRIM IDFM
              pages du site + cache 10 s         clé PRIM secrète, flux de 10 Mo trié
```

- **Render** fait le travail lourd : il interroge IDFM et trie le flux de 10 Mo. Il
  récupère aussi le temps réel SNCF (≈ 14 Mo toutes les 95 s, sans clé ni quota) et le
  fusionne avec les horaires grandes lignes (`/api/gl`, ≈ 30 Ko). L'offre gratuite
  de Cloudflare ne le permet pas (10 ms de calcul maximum).
- **Cloudflare** sert le site et relaie les données (`/api/live` et `/api/gl`) : il garde la dernière version et, toutes
  les 5 s au plus, demande à Render si elle a changé. Render ne renvoie les ≈ 230 Ko que
  lorsque les données sont nouvelles, toutes les 2 min ; sinon il répond « inchangé » en
  quelques octets. Cela préserve le quota de bande passante gratuit de Render (100 Go/mois).
  Si Render redémarre, Cloudflare continue de servir la dernière version.
- Toutes les 10 minutes, entre 5h et 2h, Cloudflare appelle le serveur pour qu'il ne se mette
  pas en veille. Ce maintien en éveil ne consomme aucun appel IDFM.
- Le serveur n'interroge IDFM que lorsque quelqu'un regarde le site, ce qui économise le quota.
- Un jeton partagé (`ACCESS_TOKEN`) empêche d'appeler le serveur sans passer par le site.

### 1. Serveur temps réel sur Render

1. Créez un compte sur https://render.com (gratuit, connexion avec GitHub).
2. *New → Blueprint* → choisissez ce dépôt. Render lit `render.yaml` et prépare le service
   `train-idf` (offre gratuite).
3. Render demande la valeur de **`PRIM_API_KEY`** : collez votre clé PRIM.
4. Validez. Une fois le service démarré, notez son adresse, par exemple
   `https://train-idf.onrender.com`.
5. Dans le service : *Environment* → copiez la valeur de **`ACCESS_TOKEN`**, générée
   automatiquement.

### 2. Site sur Cloudflare (offre gratuite)

1. Si l'adresse Render n'est pas `https://train-idf.onrender.com`, modifiez `SERVER_URL` dans
   `wrangler.toml`. Vous pouvez aussi définir `SERVER_URL` dans le Worker sur Cloudflare.
2. Worker `train` → *Settings → Variables and Secrets → Add* : type **Secret**, nom
   **`ACCESS_TOKEN`**, avec la même valeur que sur Render.
3. Relancez le déploiement (*Deployments → Retry deployment*) ou faites un `git push`.
4. Ouvrez `https://train.<votre-compte>.workers.dev`. Le premier chargement peut prendre une
   trentaine de secondes, le temps que le serveur récupère les premières données.

Vérification : `https://train.<votre-compte>.workers.dev/api/status` affiche :
- l'état de la configuration du Worker (`accessToken` : configuré ou ABSENT) ;
- l'heure du dernier appel IDFM (`lastFetch`) ;
- le volume envoyé par Render depuis son démarrage (`traffic`).

« Accès refusé » signifie que l'`ACCESS_TOKEN` est absent ou différent de celui de Render.
Ajoutez-le bien en type **Secret** et non Texte. Une erreur 401 dans `lastError` signifie que la
clé PRIM est incorrecte.

## Fiabilité des tracés

Les tracés GTFS publiés par les opérateurs contiennent parfois des erreurs. Par exemple, le
tracé principal de la ligne 6 repartait d'Étoile vers Nation puis remontait par le nord.
`npm run build:data` contrôle donc **chaque tronçon entre deux gares** par rapport au
**référentiel officiel des tracés ferrés d'IDFM** (jeu de données *traces-du-reseau-ferre-idf*) :

- un tronçon qui s'écarte de plus de 35 m du tracé officiel de sa ligne est remplacé par
  un itinéraire calculé sur ce référentiel (≈ 10 % des tronçons) ;
- chaque gare est contrôlée : toutes sont à moins de 150 m du tracé officiel de leurs lignes.

**Recalage sur les voies réelles (OpenStreetMap)** : le référentiel IDFM lui-même est
schématique à quelques endroits, surtout en souterrain. Exemples : ligne 14 au sud
(jusqu'à 120 m d'écart), ligne 13 entre Saint-Denis Porte de Paris et Carrefour Pleyel
(le tunnel réel passe à plus de 300 m de la ligne droite publiée), ligne 1 à l'Étoile,
lignes 5 et 7 à Gare de l'Est. `scripts/fix-osm.mjs` (lancé par `npm run build:data`)
compare chaque tronçon aux voies d'OpenStreetMap, cartographiées voie par voie, en tunnel
comme sur pont :
- tronçon à moins de 15 m des voies réelles (90 % du tracé) : conservé ;
- sinon, itinéraire recalculé sur les voies réelles (pour le métro, uniquement celles de
  la ligne), sans sortir du couloir du tracé d'origine ;
- RER : là où OSM nomme les voies d'une ligne (« RER A », « RER B - Ligne de Sceaux »…),
  la ligne doit rouler sur les siennes dès qu'elles sont à moins de 40 m. Dans les pôles,
  les voies de plusieurs lignes sont côte à côte : le RER A empruntait la voie du D à
  Châtelet - Les Halles et le tunnel du D jusqu'à Gare de Lyon (A, B et D se
  confondaient dans la gare, alors que les voies du A sont à 20-25 m). Une portion de
  100 m sur la voie d'une autre ligne suffit à recalculer l'itinéraire, qui préfère les
  voies propres de la ligne et évite celles nommées pour une autre ; une voie en tunnel
  n'est jamais raccordée à une voie de surface qui la croise sur le plan (le RER A
  empruntait les voies de surface de Gare de Lyon). Résultat : 10,6 km de tracés RER sur
  la voie d'une autre ligne avant, 1,7 km après, dont l'essentiel n'est pas une erreur :
  la ligne roule sur sa vraie voie, mais OSM n'a donné le nom de la ligne qu'à une voie
  voisine (RER B vers Roissy à Aulnay, RER E sur le raccordement EOLE…) ;
- RER et trains ne sont jamais recalés dans un tunnel de métro (le RER E était dessiné
  dans celui de la ligne 1 entre La Défense et Porte Maillot, le RER D dans celui de la
  14 à Gare de Lyon). Les voies « EOLE » sont celles du RER E. Un itinéraire qui suit
  presque entièrement les voies nommées pour la ligne est accepté même loin du tracé
  officiel (tunnel EOLE, à 500 m du tracé IDFM) ;
- contrôle des pôles : pour chaque paire de lignes qui s'arrêtent au même endroit, part
  du tracé où elles se confondent. Restent confondues celles qui partagent vraiment leurs
  voies (B et D entre Gare du Nord et Châtelet, A et L vers Cergy, C et H vers Pontoise,
  L et U, N et U…) ou qui sont superposées (métros 8 et 9 sous les Grands Boulevards,
  RER A sous la ligne 3 à Auber : séparés en 3D par leur profondeur) ;
- **un seul tracé par tronçon**, pour les deux sens et pour la ligne dessinée : le plus
  proche des voies réelles. Le train roule donc exactement sur le trait. Avant, le trait
  venait du référentiel officiel et le train de son propre tracé : dans les faisceaux de
  plusieurs voies, les deux prenaient parfois deux voies voisines (15 à 30 m d'écart) ;
- le dessin ne montre que les voies parcourues par les trains de voyageurs : les voies de
  service (raccordements d'ateliers, voies de garage, boucles de retournement) sont
  retirées.

Résultat : 37 tronçons recalés sur 995 contrôlés. La part du tracé à plus de 15 m d'une
voie réelle passe de 0,6 % à 0,1 % pour les trains, et de 1,2 % à 0,1 % pour la ligne
dessinée. Aucun tronçon où le train s'écarte du trait de plus de 15 m (354 avant). Si OpenStreetMap est injoignable, la mise à jour automatique est annulée
plutôt que de publier des tracés non recalés.

**Rames 3D** : une rame (agrandie en vue rapprochée, jusqu'à ≈ 300 m) dépasse souvent du
tronçon où se trouve sa tête. Ses voitures suivent la voie du tronçon précédent et du
suivant, dans les courbes comme en gare, et restent à quai au terminus au lieu de
dépasser le heurtoir. En vue rapprochée, les rames dont une voiture s'écartait de plus de
15 m de la voie sont passées de 139 sur 559 à 4 sur 522 (aucune au-delà de 50 m).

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

Les grandes lignes (`public/data/france.json` : gares et tracés ; `data/sncf-horaires.json` :
horaires, lu par le serveur) sont générées à partir des données ouvertes SNCF :

```bash
npm run build:france
```

Le workflow GitHub `.github/workflows/update-network.yml` régénère ces fichiers chaque
jour à 5h18 (heure de Paris) et les commite s'ils ont changé (nouvelles gares, nouveaux
horaires, trains ajoutés ou supprimés…).

**Qui le lance à 5h18 :** le Worker Cloudflare du site (minuteur Cloudflare, à l'heure),
qui demande à GitHub de lancer le workflow, comme le bouton « Run workflow ». Le
déclenchement programmé de GitHub arrive en effet avec des heures de retard (vers 14h
fin 2026, problème connu de GitHub) ; il reste en secours et ne fait rien si la mise à
jour du jour a déjà réussi. Mise en place, une seule fois :

1. GitHub → photo de profil → Settings → Developer settings → Personal access tokens →
   **Fine-grained tokens** → Generate new token : nom « trAIn Cloudflare », expiration la
   plus longue proposée, *Repository access* : **Only select repositories** →
   `zuulaxx/trAIn`, *Permissions* → Repository permissions → **Actions : Read and
   write** (rien d'autre). Generate token, copier le jeton.
2. Cloudflare → Workers & Pages → `train` → Settings → **Variables and Secrets** → Add :
   type **Secret**, nom `GH_DISPATCH_TOKEN`, valeur : le jeton. Deploy.
3. Vérifier : `https://train.zuulaxx.workers.dev/api/status` affiche
   `miseAJourReseau5h18: configurée`. Le lendemain, l'onglet Actions montre un run
   « Manually run » vers 5h18. Si le jeton expire, le secours de GitHub (l'après-midi)
   prend le relais : en créer un nouveau et remplacer le secret. Le temps réel (retards, voies, suppressions) ne
dépend pas de cette mise à jour : il est récupéré toutes les ≈ 95 s.

Une erreur n'arrête pas toute la mise à jour :

- **défaut dans les voies du jour** (voie coupée, gare non raccordée, train hors de ses
  rails, trouvé par `scripts/audit-3d.mjs --strict`) : seul l'endroit fautif reprend la
  version de la veille (`scripts/repair-network.mjs` : altitude de la veille sur 400 m
  autour d'une marche, tronçons de la veille pour une gare ou un trajet), tout le reste
  garde les données du jour. Le run affiche un avertissement « Mise à jour partielle ».
  Si le contrôle échoue encore, tout le réseau IDFM de la veille est gardé ;
- **téléchargement ou calcul impossible** (réseau IDFM ou grandes lignes) : la partie
  concernée garde ses données de la veille, l'autre est mise à jour.

## Structure

```
public/            site (HTML/CSS/JS, sans étape de build)
  js/network.js    réseau statique, géométrie, recherche
  js/live.js       moteur temps réel : horaires → positions, prochains passages
  js/models.js     maquettes 3D des rames (posées à la hauteur de la voie)
  js/depth.js      voies en relief : souterrain et viaduc
  js/terrain.js    relief de la carte (collines, vallées) et altitude du sol pour la 3D
  js/stations3d.js stations 3D (quais, voûte, plaques)
  js/station-fit.js stations 3D dans les pôles : voies communes, voisines, lignes au-dessus
  js/locate.js     localisation : reconnaissance du train à bord
  js/stats.js      statistiques de circulation (widget, fiches ligne et station)
  js/speed.js      compteur de vitesse (Doppler du GPS, sinon positions ou train à bord)
  js/mainline.js   grandes lignes : horaires SNCF → positions, tableaux des départs
  js/mainline-models.js  maquettes 3D des TGV, Intercités, TER (compositions, livrées)
  js/main.js       carte MapLibre et interface
  js/sheet.js      feuille glissante du panneau sur mobile
  css/app.css      style « Liquid Glass » (clair / sombre, ordinateur / tablette / mobile)
  manifest.webmanifest, icons/  application sur l'écran d'accueil (nom, icônes iPhone / Android)
  data/france.json gares et tracés des grandes lignes
src/core/siri.mjs  lecture en flux et compactage du flux PRIM (Node et Workers)
src/core/sncf.mjs  temps réel SNCF (SIRI Lite) et fusion avec les horaires
data/              horaires grandes lignes (lus par le serveur)
server/server.mjs  serveur temps réel Node (local ou Render)
worker/index.mjs   Cloudflare Worker : site + relais avec cache + maintien en éveil
render.yaml        configuration du serveur gratuit sur Render
scripts/           génération des données du réseau (GTFS IDFM, GTFS SNCF, RFN, recalage OSM)
test/              tests (npm test)
```

## Licences

Code sous licence MIT. Données © Île-de-France Mobilités (Licence Mobilités / ODbL),
© SNCF Voyageurs et SNCF Réseau (open data, Licence Ouverte / ODbL), tracés recalés sur
les voies © contributeurs OpenStreetMap (ODbL), fond de carte © OpenStreetMap, OpenFreeMap, OpenMapTiles,
relief © Mapterhorn (IGN RGE ALTI, Copernicus GLO-30).
