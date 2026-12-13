-- A payoff for places whose whole point is a game.
--
-- Minigolf was harvested as an anchor with no payoff tag, and anything without a payoff is
-- `look_at_only` by definition — so 181 minigolf courses were filed under "Nur zum Schauen",
-- alongside monuments and viewpoints, and never reached the deck. For a three- and a
-- six-year-old, minigolf is very nearly the definition of something to *do*.
--
-- None of the existing nine fit: it is not climbing, water, animals, a cave, a view, a
-- slide, a fire, digging or hiding. Rather than stretch one of them until it stops meaning
-- anything, this adds the tag that was missing.
INSERT INTO tag (key, label, kind) VALUES ('spielen', 'Spielen', 'payoff')
  ON CONFLICT (key) DO NOTHING;
