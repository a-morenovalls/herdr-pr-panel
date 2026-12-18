# herdr-pr-panel

**Panel de pull requests de GitHub para Herdr.app**: la PR de la rama en la que estás, a la vista y
manejable sin salir de la app. Estado, revisiones, checks, hilos, merge, bandeja de tus PRs y un
puente directo con el agente de tu espacio.

> *A native Herdr.app mod that shows and drives the GitHub pull request of the branch you are on:
> review threads, checks and CI logs, merge, an inbox with notifications, stacked PRs, worktree
> cleanup, and one-click hand-off to your coding agent. The UI is in Spanish.*

<p>
  <img src="docs/summary.png" width="32%" alt="Resumen">
  <img src="docs/comments.png" width="32%" alt="Comentarios">
  <img src="docs/checks.png" width="32%" alt="Checks">
</p>

Es un **mod nativo** de Herdr.app (JavaScript sobre GPUI): se dibuja como un pane o una columna de la
app, no como una terminal. Todo pasa por el CLI [`gh`](https://cli.github.com) con tu sesión.

## Qué hace

- **Sigue la pestaña enfocada**: detecta el repo y la rama de sus terminales y muestra su PR.
- **Resumen**: estado de merge, reviewers y su veredicto, barra de checks, hilos sin resolver,
  etiquetas, asignados, pila de PRs y tarea enlazada.
- **Merge** con squash / merge / rebase, auto-merge y borrado de rama. Se comprueba que la rama no
  haya cambiado mientras confirmas.
- **Revisión**: aprobar, pedir cambios o comentar; pedir revisores; comentar `/review` para lanzar un
  bot de revisión.
- **Hilos de revisión** con su diff: responder, resolver, ir al código, aplicar sugerencias
  ```` ```suggestion ```` con un clic.
- **Responder en la conversación**: los comentarios y reviews generales no tienen hilos en
  GitHub, así que «Responder» publica un comentario nuevo que cita el original y menciona a su autor.
  El panel reconoce esas citas y muestra las respuestas anidadas bajo el comentario que contestan.
- **Editor Markdown**: comentarios, respuestas, reviews, descripción y nueva PR tienen barra de formato
  (negrita, cursiva, tachado, código, cita, listas, enlace) y vista previa en vivo, que se puede ocultar.
- **Checks**: log del job fallido dentro del panel, re-ejecutar fallidos y un bucle
  **«arréglalo hasta que pase»** con el agente.
- **Archivos** cambiados, que se abren en el diff o en el editor de Herdr.
- **Enviar al agente**: cualquier hilo, comentario, check fallido o sugerencia se convierte en un
  prompt para el agente de tu espacio (`hc send`).
- **Bandeja**: tus PRs abiertas y las que te piden revisar, con avisos (checks rojos, aprobación,
  conflictos, comentarios nuevos) y contador opcional en el Dock.
- **Crear la PR** desde el panel con la plantilla del repo, o pedir al agente que la redacte.
- **Limpiar worktrees** de ramas ya mergeadas, sin tocar nada que se pueda perder.

## Requisitos

- **Herdr.app** (probado con 0.1.21).
- **`gh`** autenticado (`gh auth login`) con acceso a tus repos.
- **git**, y **python3** para aplicar sugerencias (viene con macOS).

## Instalación

```sh
git clone https://github.com/a-morenovalls/herdr-pr-panel.git
cd herdr-pr-panel
./install.sh
```

`install.sh` copia `mod/` a `~/.config/herdr-app/mods/pr-panel` (o `$HERDR_APP_HOME/mods/pr-panel`) y
lo valida con `herdr-app check`. Herdr recarga el mod en caliente.

Para actualizar: `git pull && ./install.sh`. Copia en vez de enlazar porque con un symlink la app no
detecta los cambios.

## Abrirlo

### Como columna fija (recomendado)

La columna persiste entre reinicios y sigue la pestaña enfocada.

1. Si usas un layout de los que trae Herdr, duplícalo primero (los incluidos no se editan):

   ```sh
   herdr-app do layout.clone '{"name":"main","as":"mi-layout"}'
   ```

2. En `~/.config/herdr-app/layouts/mi-layout.json`, añade este bloque a `children` de la raíz:

   ```json
   { "id": "pr", "type": "column", "size": { "px": 440 }, "min": 320, "background": "chrome", "resizable": true,
     "children": [{ "id": "pr-panel", "type": "block",
                    "content": { "mod": "pr-panel", "props": { "follow": true, "block": "pr" } } }] }
   ```

3. Opcional, un atajo para mostrarla u ocultarla en `~/.config/herdr-app/keys.json`:

   ```json
   { "global": { "cmd-alt-p": "layout.toggle:pr" } }
   ```

El **✕** de su cabecera la oculta, y en la paleta (⌘⇧P) está «PR: Mostrar u ocultar la columna de la
PR».

### Otras formas

- **⌘-clic en una URL de PR** de GitHub en una terminal: la abre en un pane al lado.
- **Por script**, como pane:

  ```sh
  herdr-app do pane.split '{"direction":"right","mod":"pr-panel","props":{"pr":"https://github.com/owner/repo/pull/1"}}'
  ```

  Props: `follow` (seguir la pestaña enfocada), `tab` (una pestaña concreta), `pr` (URL de una PR),
  `folder` (carpeta del repo).

## Vistas

| Vista | Qué muestra | Acciones |
|---|---|---|
| Resumen | merge, acciones, revisión del bot, reviewers, checks, comentarios, pila, tarea, etiquetas y asignados | mergear, auto-merge, `/review`, actualizar rama, re-ejecutar fallidos, pedir revisión, revisar, borrador ↔ lista, cerrar / reabrir |
| Descripción | Markdown renderizado (alertas `[!NOTE]`, checklists, enlaces) | editar y guardar (⌘⏎) |
| Comentarios | hilos de revisión con diff, conversación y reviews | responder, resolver, al agente, ir al código, aplicar sugerencia, comentar (⌘⏎) |
| Checks | agrupados por estado, con duración | ver el log del job fallido, al agente con el log, re-ejecutar, bucle de CI |
| Archivos | archivos cambiados con +/− | abrir el diff de la rama o el archivo; si la rama no está en local, el diff en GitHub |

El **título** se edita con el ✎ de la cabecera.

## Funciones en detalle

### Bucle de CI «arréglalo hasta que pase»

Manda al agente los checks fallidos con el final de su log. Tú revisas y haces push; cuando CI termina
con el commit nuevo, si sigue fallando le reenvía el error, y si pasa te avisa. Para tras 3 intentos.
El estado se guarda por PR, y la columna lo hace avanzar aunque esa PR no esté en pantalla.

### Sugerencias

«Aplicar sugerencia» cambia el archivo local y el commit lo haces tú. Solo se aplica si:

- la rama de la PR está abierta en la pestaña;
- el hilo no está desactualizado;
- el archivo no ha cambiado desde el commit de la PR.

Si no, «Sugerencia al agente» deja que la adapte el agente.

### Bandeja y avisos

Se abre con ☰ en la cabecera, la tecla `i` o «PR: Bandeja» en la paleta. Muestra tus PRs abiertas y
las que te piden revisar, con checks, aprobación, conflictos e hilos sin resolver.

- Clic en una PR la fija en el panel; «Volver a la pestaña» la suelta.
- «Ir al espacio» va al espacio de esa rama; si no hay ninguno, «Crear worktree» la abre como espacio.
- La columna consulta la bandeja cada 2 minutos y avisa de:
  - checks en rojo o en verde;
  - aprobaciones o cambios pedidos;
  - conflictos;
  - comentarios nuevos;
  - revisiones que te piden.
- Al hacer clic en un aviso vas al espacio de esa rama.
- El contador del Dock es opcional y se activa en la bandeja.

### Pilas de PRs

Si la base de la PR es la rama de otra PR, o hay PRs encima, muestra la cadena. «Actualizar la pila»
actualiza las desactualizadas de abajo arriba.

### Crear la PR

Cuando la rama no tiene PR, el panel muestra un formulario:

- título, tomado del último commit;
- base, la rama por defecto;
- descripción, con la plantilla del repo;
- casilla de borrador.

«Que la redacte el agente» le pide escribir `~/.config/herdr-app/data/pr-panel/drafts/<rama>.md` y el
panel lo recoge en cuanto aparece. Si la rama no está subida, hace `git push -u origin HEAD` antes de
crearla, con confirmación.

### Limpiar worktrees mergeados

Desde la bandeja, o «PR: Limpiar worktrees de ramas mergeadas» en la paleta.

**Qué busca:**

- Worktrees del directorio de worktrees de Herdr (`worktrees.directory` en `settings.json`, por
  defecto `~/.herdr/worktrees`) cuya rama tiene una PR mergeada y ninguna abierta.
- Espacios que apuntan a una carpeta de worktree que ya no existe.

**Cuáles ofrece borrar:** solo los que no pierden nada:

- sin cambios ni archivos sin seguimiento;
- con HEAD dentro de la PR mergeada;
- sin bloquear;
- sin un agente trabajando en su espacio.

El resto aparece en «Se quedan», con el motivo.

**Qué hace al confirmar:**

1. Cierra el espacio.
2. Ejecuta `git worktree remove` (nunca con `--force`).
3. Si lo marcas, borra la rama local.

Los archivos ignorados por git (`node_modules`, `.env`…) se van con la carpeta.

### Bot de revisión con IA

Si tu repo tiene un bot que revisa la PR al comentar `/review`, el panel muestra su veredicto y sus
hallazgos en una tarjeta propia. Cada hallazgo tiene «Al agente», «Ignorar» (resuelve el hilo),
«Justificar» e «Ir al código». Los `[Bug]` sin resolver se avisan en la tarjeta de merge.

El panel reconoce los comentarios con este formato:

- un comentario de resumen que contiene `<!-- ai-pr-review:summary -->` y `## AI Review · <veredicto>`;
- un hilo de revisión por hallazgo, con `<!-- ai-pr-review:finding:<id> -->` y un título
  `**🔴 [Bug] …**`, `**🟡 [Logic] …**` o `**🔵 [Minor] …**`;
- una respuesta con `<!-- ai-pr-review:fixed -->` cuando un commit posterior lo arregla.

Sin un bot así, la tarjeta no aparece y el botón `/review` solo deja el comentario.

### Tarea de KanbanFlow (opcional)

Si la descripción enlaza una tarea (`kanbanflow.com/t/<id>`), el panel muestra su columna y deja
moverla. Necesita tu token de API en un archivo:

```sh
mkdir -p ~/.config/herdr-app/data/pr-panel
printf '%s' 'TU_TOKEN' > ~/.config/herdr-app/data/pr-panel/kanbanflow-token
chmod 600 ~/.config/herdr-app/data/pr-panel/kanbanflow-token
```

## Seguridad

- **Confirmación en el propio panel** para las acciones que cambian la PR, la pila, el tablero o tu
  repo local. No la piden comentar, responder, resolver, revisar, `/review`, re-ejecutar checks,
  pedir revisión, etiquetas ni asignados.
- **Merge**: usa `gh pr merge --match-head-commit <sha>`, así que si alguien empuja otro commit
  mientras confirmas, el merge falla en lugar de entrar. Se lanza fuera de tu repo para no tocar tu
  checkout. La rama remota se borra solo si el repo no lo hace ya y la PR no viene de un fork.
- **Prompts al agente**: piden no hacer commit, push ni responder en GitHub. Esas decisiones son
  tuyas.
- **Sin secretos en el repo**: el panel usa tu sesión de `gh`, y el token de KanbanFlow vive en un
  archivo tuyo.

## Teclas y comandos

Con el panel enfocado:

- `1`–`5`: cambiar de vista;
- `i`: bandeja;
- `r`: actualizar;
- `o`: abrir en GitHub;
- `Esc`: cancelar la confirmación abierta.

Comandos del mod, para `keys.json` o `herdr-app do pr-panel.<comando>`:

| Comando | Qué hace |
|---|---|
| `refresh`, `open`, `close` | actualizar, abrir en GitHub, cerrar el panel o la columna |
| `summary`, `description`, `comments`, `checks`, `files` | cambiar de vista |
| `inbox`, `unpin` | mostrar u ocultar la bandeja, soltar la PR fijada |
| `review` | comentar `/review` |
| `merge` | abrir la confirmación de merge |
| `cleanup` | buscar worktrees mergeados |
| `cancel` | cerrar la confirmación abierta |

## Datos que guarda

Todo vive en `~/.config/herdr-app/data/pr-panel/`:

- preferencias: vista, método de merge, avisos;
- estado del bucle de CI;
- borradores de PR del agente;
- token de KanbanFlow, si lo creas.

## Desarrollo

```
mod/main.js       la vista: cabecera, pestañas, resumen, comentarios, checks
mod/features.js   archivos, revisar, sugerencias, logs y bucle de CI, bandeja y avisos, pila,
                  etiquetas/asignados/título, crear PR, bot de revisión, KanbanFlow
mod/github.js     lecturas (GraphQL) y escrituras vía gh
mod/local.js      git local: diff y editor en la app, sugerencias, push, worktrees
mod/cleanup.js    limpieza de worktrees de ramas mergeadas
mod/ai.js         lee el resumen y los hallazgos del bot de revisión
mod/kanban.js     API de KanbanFlow
mod/prompts.js    prompts para el agente
mod/format.js     tiempos, colores y etiquetas
mod/link.js       ⌘-clic en URLs de PR
mod/mod.json      título, paleta y link handler
```

Flujo de trabajo:

1. Edita `mod/`.
2. Ejecuta `./install.sh`.
3. Mira el resultado con `herdr-app shot` y los errores con `herdr-app status`.

La API de mods está documentada en `~/.config/herdr-app/AGENTS.md`, `herdr.d.ts` y `gpui-kit.d.ts`.
Herdr regenera esos archivos en cada arranque y también deja `gpui-kit.d.ts` y `jsconfig.json` dentro
de `mod/`, para el editor (están en `.gitignore`).

## Licencia

[MIT](LICENSE)
