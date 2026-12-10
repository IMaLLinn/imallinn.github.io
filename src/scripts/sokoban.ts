import { playSound } from './sound';

const directions = {
  left: [-1, 0], up: [0, -1], down: [0, 1], right: [1, 0],
} as const;
type Direction = keyof typeof directions;
const arrows: Partial<Record<string, Direction>> = {
  ArrowLeft: 'left', ArrowUp: 'up', ArrowDown: 'down', ArrowRight: 'right',
};
const size = 5;

function step(index: number, direction: Direction) {
  const [dx, dy] = directions[direction];
  const x = index % size + dx;
  const y = Math.floor(index / size) + dy;
  return x >= 0 && y >= 0 && x < size && y < size ? y * size + x : -1;
}

function setupSokoban(game: HTMLElement, signal: AbortSignal) {
  const board = game.querySelector<HTMLElement>('[data-sokoban-board]')!;
  const cells = [...board.querySelectorAll<HTMLElement>('[data-cell]')];
  const playerSprite = board.querySelector('[data-player]')!;
  const boxSprite = board.querySelector('[data-box]')!;
  const status = game.querySelector<HTMLElement>('[data-sokoban-status]')!;
  const startPlayer = cells.findIndex(({ dataset }) => dataset.tile === 'p');
  const startBox = cells.findIndex(({ dataset }) => dataset.tile === 'b');
  const goal = cells.findIndex(({ dataset }) => dataset.tile === 'g');
  let player = startPlayer;
  let box = startBox;
  let solved = false;

  const position = (index: number) => `第 ${Math.floor(index / size) + 1} 行第 ${index % size + 1} 列`;

  function render() {
    cells[player].append(playerSprite);
    cells[box].append(boxSprite);
    game.toggleAttribute('data-solved', solved);
    for (const cell of cells) cell.removeAttribute('data-neighbor');
    if (!solved) {
      for (const direction of Object.keys(directions) as Direction[]) {
        const adjacent = cells[step(player, direction)];
        if (adjacent && adjacent.dataset.tile !== '#') adjacent.dataset.neighbor = '';
      }
    }
    const boardState = `猫在${position(player)}，箱子在${position(box)}，目标在${position(goal)}。`;
    status.textContent = solved ? '箱子已推到目标，可以重玩。' : boardState;
  }

  function move(direction: Direction) {
    if (solved) return;
    const next = step(player, direction);
    if (!cells[next] || cells[next].dataset.tile === '#') return;
    if (next === box) {
      const destination = step(box, direction);
      if (!cells[destination] || cells[destination].dataset.tile === '#') return;
      box = destination;
      playSound('push');
    }
    player = next;
    solved = box === goal;
    render();
  }

  board.addEventListener('keydown', (event) => {
    const direction = arrows[event.key];
    if (!direction || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    move(direction);
  }, { signal });
  board.addEventListener('click', (event) => {
    const target = event.target;
    const cell = target instanceof Element ? target.closest<HTMLElement>('[data-cell]') : null;
    if (!cell) return;
    const index = Number(cell.dataset.cell);
    const direction = (Object.keys(directions) as Direction[]).find((candidate) => step(player, candidate) === index);
    if (direction) move(direction);
  }, { signal });
  for (const button of game.querySelectorAll<HTMLButtonElement>('[data-move]')) {
    button.addEventListener('click', () => move(button.dataset.move as Direction), { signal });
  }
  game.querySelector('[data-restart]')?.addEventListener('click', () => {
    player = startPlayer;
    box = startBox;
    solved = false;
    render();
  }, { signal });
  render();
}

let listeners: AbortController | undefined;
document.addEventListener('astro:before-swap', () => listeners?.abort());
document.addEventListener('astro:page-load', () => {
  listeners?.abort();
  const game = document.querySelector<HTMLElement>('[data-sokoban]');
  if (!game) return;
  listeners = new AbortController();
  setupSokoban(game, listeners.signal);
});
