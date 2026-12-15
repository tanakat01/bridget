import { newGame, parseMove, playMove } from "./bridget-rules.mjs";

export function analysisPath(node) {
  const path = [];
  for (let position = node; position.parent; position = position.parent) path.push(position);
  return path.reverse();
}

export function createAnalysisTree(saved) {
  const root = { position: newGame(), children: new Map() };
  let current = root;

  function branch(parent, move) {
    if (!parent.children.has(move.token)) {
      parent.children.set(move.token, { parent, move, position: playMove(parent.position, move), children: new Map() });
    }
    return parent.children.get(move.token);
  }

  function select(node) {
    current = node;
    for (const child of analysisPath(node)) child.parent.next = child;
    return current;
  }

  function addLine(moves, index) {
    let node = root;
    let origin = root;
    for (const [ply, move] of moves.entries()) {
      node.next = branch(node, move);
      node = node.next;
      if (ply + 1 === index) origin = node;
    }
    return select(origin);
  }

  function pack(node) {
    return Array.from(node.children.values(), (child) => [child.move.token, pack(child)]);
  }

  if (saved?.version === 1) {
    function unpack(parent, children) {
      for (const [token, subtree] of children) unpack(branch(parent, parseMove(token)), subtree);
    }
    unpack(root, saved.children);
    select(saved.cursor.reduce((node, token) => node.children.get(token), root));
  }

  return {
    root,
    get current() { return current; },
    addLine,
    select,
    play: (move) => select(branch(current, move)),
    snapshot: () => ({ version: 1, children: pack(root), cursor: analysisPath(current).map(({ move }) => move.token) }),
  };
}
