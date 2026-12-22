# Chess Companion

Lê o tabuleiro da tela compartilhada, acompanha os lances e explica os melhores lances com o Stockfish. Tudo roda no navegador: nada é enviado pra lugar nenhum.

**Como usar:** Share screen → arraste um quadrado em volta das 64 casas → Calibrate → jogue. Funciona na posição inicial ou no meio da partida: o app reconhece as peças, descobre que lado está embaixo, de quem é a vez (pelo destaque do último lance) e os roques. Peça lida errada? Clique na casa no tabuleiro grande.
As sugestões e explicações aparecem com **Training board** ligado (jogo contra bot, tabuleiro demo ou análise própria).
Partidas contra outras pessoas: jogue normal e use **End game & review** depois.

Arquivos: `index.html` (layout), `app.js` (visão, lances, explicações, revisão), `recognizer.js` + `model/chessbot.bin` (rede neural que reconhece as peças, pesos do [ChessboardFenTensorflowJs](https://github.com/Elucidation/ChessboardFenTensorflowJs), MIT), `chess.js` (regras, BSD), `stockfish.*` (motor, GPL).
