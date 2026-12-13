-- 0002_seed_tags — the payoff vocabulary.
--
-- Payoff is what a child actually gets to *do*, not what there is to look at. An outing
-- with no payoff tag is look_at_only and ranks down hard. These are inferred from source
-- evidence (tags, geometry, geotope type), never invented (ADR 0002).

INSERT INTO tag (key, label, kind) VALUES
  ('klettern',    'Klettern',        'payoff'),
  ('wasser',      'Wasser',          'payoff'),
  ('tiere',       'Tiere',           'payoff'),
  ('hoehle',      'Höhle',           'payoff'),
  ('aussicht',    'Aussicht',        'payoff'),
  ('rutschen',    'Rutschen',        'payoff'),
  ('feuer',       'Feuer & Grillen', 'payoff'),
  ('buddeln',     'Buddeln',         'payoff'),
  ('verstecken',  'Verstecken',      'payoff'),

  ('wc',            'Toilette',        'feature'),
  ('einkehr',       'Einkehr',         'feature'),
  ('parkplatz',     'Parkplatz',       'feature'),
  ('spielplatz',    'Spielplatz',      'feature'),
  ('grillstelle',   'Grillstelle',     'feature'),
  ('schutzhuette',  'Schutzhütte',     'feature'),
  ('barrierearm',   'Kinderwagen',     'feature'),

  ('burg',        'Burg & Ruine',    'theme'),
  ('geologie',    'Geologie',        'theme'),
  ('bergwerk',    'Bergwerk',        'theme'),
  ('lehrpfad',    'Lehrpfad',        'theme'),
  ('erlebnispfad','Erlebnispfad',    'theme'),
  ('sagen',       'Sagen & Geschichten', 'theme'),

  ('wald',        'Wald',            'terrain'),
  ('fels',        'Fels',            'terrain'),
  ('tal',         'Tal',             'terrain'),
  ('see',         'See',             'terrain'),
  ('bach',        'Bach',            'terrain'),
  ('wiese',       'Wiese',           'terrain'),
  ('steinbruch',  'Steinbruch',      'terrain');
