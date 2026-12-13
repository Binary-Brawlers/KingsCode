// Copyright (c) 2026 Kubai087. Licensed under the Kubai Icons License; see LICENSE.
// Selected Kubai Line glyphs rendered at stroke 2 with their motion layers.
export const lineGlyphs = {
  "ArrowDownToLine": {
    "glyph": "download",
    "markup": "<g data-l=\"all\"><g data-l=\"tray\"><path d=\"M4 14.25V17.25A2.75 2.75 0 0 0 6.75 20H17.25A2.75 2.75 0 0 0 20 17.25V14.25\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"shaft\"><path d=\"M12 4L12 15.6\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"head\"><path d=\"M7 10.6L12 15.6L17 10.6\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "draw",
      "on": [
        "shaft",
        "head"
      ]
    }
  },
  "ArrowLeft": {
    "glyph": "arrow-left",
    "markup": "<g data-l=\"all\"><g data-l=\"arrow\"><path d=\"M20.7 12L4.7 12M9.7 17L4.7 12L9.7 7\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": "all",
      "x": [
        -1.6,
        0.3
      ],
      "y": [
        0,
        0
      ]
    }
  },
  "ArrowRight": {
    "glyph": "arrow-right",
    "markup": "<g data-l=\"all\"><g data-l=\"arrow\"><path d=\"M3.3 12L19.3 12M14.3 7L19.3 12L14.3 17\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": "all",
      "x": [
        1.6,
        -0.3
      ],
      "y": [
        0,
        0
      ]
    }
  },
  "ArrowUp": {
    "glyph": "arrow-up",
    "markup": "<g data-l=\"all\"><g data-l=\"arrow\"><path d=\"M12 20.7L12 4.7M7 9.7L12 4.7L17 9.7\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": "all",
      "x": [
        0,
        0
      ],
      "y": [
        -1.6,
        0.3
      ]
    }
  },
  "ArrowUpRight": {
    "glyph": "arrow-up-right",
    "markup": "<g data-l=\"all\"><g data-l=\"arrow\"><path d=\"M5.686 18.314L17 7M9.929 7L17 7L17 14.071\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": "all",
      "x": [
        1.2,
        -0.25
      ],
      "y": [
        -1.2,
        0.25
      ]
    }
  },
  "Box": {
    "glyph": "cube",
    "markup": "<g data-l=\"all\"><g data-l=\"cube\"><path d=\"M20 15.06C20 15.703 20 16.155 19.799 16.503C19.598 16.851 19.207 17.076 18.65 17.398L13.35 20.458C12.793 20.78 12.402 21.006 12 21.006C11.598 21.006 11.207 20.78 10.65 20.458L5.35 17.398C4.793 17.076 4.402 16.851 4.201 16.503C4 16.155 4 15.703 4 15.06L4 8.94C4 8.297 4 7.845 4.201 7.497C4.402 7.149 4.793 6.924 5.35 6.602L10.65 3.542C11.207 3.22 11.598 2.994 12 2.994C12.402 2.994 12.793 3.22 13.35 3.542L18.65 6.602C19.207 6.924 19.598 7.149 19.799 7.497C20 7.845 20 8.297 20 8.94Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"edges\"><path d=\"M4 7.381L12 12L20 7.381M12 12L12 21.238\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "bounce",
      "on": "all",
      "o": [
        12,
        21
      ],
      "amp": 1.2
    }
  },
  "Cable": {
    "glyph": "plug",
    "markup": "<g data-l=\"all\"><g data-l=\"prongs\"><path d=\"M9 3L9 9M15 3L15 9\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"body\"><path d=\"M6 9.889C6 9.528 6 9.293 6.146 9.146C6.293 9 6.529 9 6.889 9L17.111 9C17.471 9 17.707 9 17.854 9.146C18 9.293 18 9.528 18 9.889L18 11C18 12.772 18 14.657 16.828 15.828C15.657 17 13.772 17 12 17L12 17C10.228 17 8.343 17 7.172 15.828C6 14.657 6 12.772 6 11Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"cable\"><path d=\"M12 17L12 21\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": "all",
      "y": [
        -1.3,
        0.3
      ]
    }
  },
  "CalendarDays": {
    "glyph": "calendar-days",
    "markup": "<g data-l=\"all\"><g data-l=\"box\"><path d=\"M4 10.3C4 7.7 4 6.05 5.025 5.025C6.05 4 7.7 4 10.3 4L13.7 4C16.3 4 17.95 4 18.975 5.025C20 6.05 20 7.7 20 10.3L20 13.7C20 16.3 20 17.95 18.975 18.975C17.95 20 16.3 20 13.7 20L10.3 20C7.7 20 6.05 20 5.025 18.975C4 17.95 4 16.3 4 13.7Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"band\"><path d=\"M5 8L19 8\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"d0\" data-vc=\"0\"><path d=\"M7 11.9C7 11.528 7 11.293 7.146 11.146C7.293 11 7.529 11 7.9 11L8.1 11C8.472 11 8.707 11 8.854 11.146C9 11.293 9 11.528 9 11.9L9 12.1C9 12.472 9 12.707 8.854 12.854C8.707 13 8.472 13 8.1 13L7.9 13C7.529 13 7.293 13 7.146 12.854C7 12.707 7 12.472 7 12.1Z\" fill=\"currentColor\"/></g><g data-l=\"d1\" data-vc=\"1\"><path d=\"M11 11.9C11 11.528 11 11.293 11.146 11.146C11.293 11 11.528 11 11.9 11L12.1 11C12.472 11 12.707 11 12.854 11.146C13 11.293 13 11.528 13 11.9L13 12.1C13 12.472 13 12.707 12.854 12.854C12.707 13 12.472 13 12.1 13L11.9 13C11.528 13 11.293 13 11.146 12.854C11 12.707 11 12.472 11 12.1Z\" fill=\"currentColor\"/></g><g data-l=\"d2\" data-vc=\"2\"><path d=\"M15 11.9C15 11.528 15 11.293 15.146 11.146C15.293 11 15.528 11 15.9 11L16.1 11C16.471 11 16.707 11 16.854 11.146C17 11.293 17 11.528 17 11.9L17 12.1C17 12.472 17 12.707 16.854 12.854C16.707 13 16.471 13 16.1 13L15.9 13C15.528 13 15.293 13 15.146 12.854C15 12.707 15 12.472 15 12.1Z\" fill=\"currentColor\"/></g><g data-l=\"d3\" data-vc=\"3\"><path d=\"M7 15.9C7 15.528 7 15.293 7.146 15.146C7.293 15 7.529 15 7.9 15L8.1 15C8.472 15 8.707 15 8.854 15.146C9 15.293 9 15.528 9 15.9L9 16.1C9 16.471 9 16.707 8.854 16.854C8.707 17 8.472 17 8.1 17L7.9 17C7.529 17 7.293 17 7.146 16.854C7 16.707 7 16.471 7 16.1Z\" fill=\"currentColor\"/></g><g data-l=\"d4\" data-vc=\"4\"><path d=\"M11 15.9C11 15.528 11 15.293 11.146 15.146C11.293 15 11.528 15 11.9 15L12.1 15C12.472 15 12.707 15 12.854 15.146C13 15.293 13 15.528 13 15.9L13 16.1C13 16.471 13 16.707 12.854 16.854C12.707 17 12.472 17 12.1 17L11.9 17C11.528 17 11.293 17 11.146 16.854C11 16.707 11 16.471 11 16.1Z\" fill=\"currentColor\"/></g><g data-l=\"d5\" data-vc=\"5\"><path d=\"M15 15.9C15 15.528 15 15.293 15.146 15.146C15.293 15 15.528 15 15.9 15L16.1 15C16.471 15 16.707 15 16.854 15.146C17 15.293 17 15.528 17 15.9L17 16.1C17 16.471 17 16.707 16.854 16.854C16.707 17 16.471 17 16.1 17L15.9 17C15.528 17 15.293 17 15.146 16.854C15 16.707 15 16.471 15 16.1Z\" fill=\"currentColor\"/></g></g>",
    "effect": {
      "t": "variable",
      "on": [
        "d0",
        "d1",
        "d2",
        "d3",
        "d4",
        "d5"
      ],
      "mode": "cumulative",
      "step": 110
    }
  },
  "Check": {
    "glyph": "check",
    "markup": "<g data-l=\"all\"><g data-l=\"check\"><path d=\"M4 11.785L9.617 17.402L20 5.998\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "draw",
      "on": [
        "check"
      ]
    }
  },
  "CheckCircle2": {
    "glyph": "circle-check",
    "markup": "<g data-l=\"all\"><g data-l=\"ring\"><path d=\"M3 12A9 9 0 1 1 21 12A9 9 0 1 1 3 12Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"check\"><path d=\"M7.652 12.385L10.705 15.438L16.348 9.24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "draw",
      "on": [
        "check"
      ]
    }
  },
  "CirclePlay": {
    "glyph": "play-circle",
    "markup": "<g data-l=\"all\"><g data-l=\"encl\"><path d=\"M3 12A9 9 0 1 1 21 12A9 9 0 1 1 3 12Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"tri\"><path d=\"M7 11.57C7 8.197 7 6.462 8.294 5.749C9.588 5.036 11.055 5.964 13.905 7.766L14.585 8.197C17.068 9.767 18.422 10.623 18.422 12C18.422 13.377 17.068 14.233 14.585 15.803L13.905 16.234C11.055 18.036 9.588 18.964 8.294 18.251C7 17.538 7 15.803 7 12.43Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"4\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\" transform=\"translate(12 12) scale(0.5) translate(-12 -12)\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": [
        "tri"
      ],
      "x": [
        0.9
      ],
      "ms": 420
    }
  },
  "Clock3": {
    "glyph": "clock",
    "markup": "<g data-l=\"all\"><g data-l=\"face\"><path d=\"M3 12A9 9 0 1 1 21 12A9 9 0 1 1 3 12Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"min\"><path d=\"M12 12L12 7\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"hour\"><path d=\"M12 12L15.9 14.25\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "rotate",
      "on": [
        "min"
      ],
      "deg": 360,
      "o": [
        12,
        12
      ]
    }
  },
  "Code2": {
    "glyph": "code",
    "markup": "<g data-l=\"all\"><g data-l=\"left\"><path d=\"M7.5 7L3 12L7.5 17\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"slash\"><path d=\"M13 4L11 20\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"right\"><path d=\"M16.5 7L21 12L16.5 17\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "draw",
      "on": [
        "left",
        "slash",
        "right"
      ],
      "stagger": 120
    }
  },
  "Copy": {
    "glyph": "copy",
    "markup": "<defs><mask id=\"ICON_ID-m0\" maskUnits=\"userSpaceOnUse\" x=\"-6\" y=\"-6\" width=\"36\" height=\"36\"><rect x=\"-6\" y=\"-6\" width=\"36\" height=\"36\" fill=\"#fff\"/><g data-l=\"front\"><path d=\"M9 13.05C9 11.378 9 10.318 9.659 9.659C10.318 9 11.378 9 13.05 9L15.95 9C17.622 9 18.682 9 19.341 9.659C20 10.318 20 11.378 20 13.05L20 15.95C20 17.622 20 18.682 19.341 19.341C18.682 20 17.622 20 15.95 20L13.05 20C11.378 20 10.318 20 9.659 19.341C9 18.682 9 17.622 9 15.95Z\" fill=\"#000\" stroke=\"#000\" stroke-width=\"5.5\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></mask></defs><g data-l=\"all\"><g mask=\"url(#ICON_ID-m0)\"><g data-l=\"back\"><path d=\"M4 8.05C4 6.378 4 5.318 4.659 4.659C5.318 4 6.378 4 8.05 4L10.95 4C12.622 4 13.682 4 14.341 4.659C15 5.318 15 6.378 15 8.05L15 10.95C15 12.622 15 13.682 14.341 14.341C13.682 15 12.622 15 10.95 15L8.05 15C6.378 15 5.318 15 4.659 14.341C4 13.682 4 12.622 4 10.95Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g><g data-l=\"front\"><path d=\"M9 13.05C9 11.378 9 10.318 9.659 9.659C10.318 9 11.378 9 13.05 9L15.95 9C17.622 9 18.682 9 19.341 9.659C20 10.318 20 11.378 20 13.05L20 15.95C20 17.622 20 18.682 19.341 19.341C18.682 20 17.622 20 15.95 20L13.05 20C11.378 20 10.318 20 9.659 19.341C9 18.682 9 17.622 9 15.95Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": [
      {
        "t": "keys",
        "on": [
          "front"
        ],
        "x": [
          1
        ],
        "y": [
          1
        ]
      },
      {
        "t": "keys",
        "on": [
          "back"
        ],
        "x": [
          -0.9
        ],
        "y": [
          -0.9
        ]
      }
    ]
  },
  "Database": {
    "glyph": "database",
    "markup": "<g data-l=\"all\"><g data-l=\"can\"><path d=\"M5 6A7 3 0 0 1 19 6V18A7 3 0 0 1 5 18Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"r1\"><path d=\"M5 6A7 3 0 0 0 19 6\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"r2\"><path d=\"M5 12A7 3 0 0 0 19 12\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "draw",
      "on": [
        "r1",
        "r2"
      ],
      "stagger": 140
    }
  },
  "Expand": {
    "glyph": "expand",
    "markup": "<g data-l=\"all\"><g data-l=\"a1\"><path d=\"M10.5 10.5L4 4M4 9.657L4 4L9.657 4\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"a2\"><path d=\"M13.5 13.5L20 20M20 14.343L20 20L14.343 20\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": [
      {
        "t": "keys",
        "on": [
          "a1"
        ],
        "x": [
          -1,
          0
        ],
        "y": [
          -1,
          0
        ]
      },
      {
        "t": "keys",
        "on": [
          "a2"
        ],
        "x": [
          1,
          0
        ],
        "y": [
          1,
          0
        ]
      }
    ]
  },
  "GitBranch": {
    "glyph": "git-branch",
    "markup": "<g data-l=\"all\"><g data-l=\"main\"><path d=\"M6 4.5L6 16.25\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"branch\"><path d=\"M8.25 18.5A9.75 9.75 0 0 0 18 8.75\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"n1\"><path d=\"M15.75 6.5A2.25 2.25 0 1 1 20.25 6.5A2.25 2.25 0 1 1 15.75 6.5Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"n2\"><path d=\"M3.75 18.5A2.25 2.25 0 1 1 8.25 18.5A2.25 2.25 0 1 1 3.75 18.5Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": [
      {
        "t": "draw",
        "on": [
          "branch"
        ]
      },
      {
        "t": "keys",
        "on": [
          "n1"
        ],
        "o": [
          18,
          6.5
        ],
        "s": [
          0.6,
          1.1
        ],
        "ms": 320
      }
    ]
  },
  "GitPullRequest": {
    "glyph": "git-pull-request",
    "markup": "<g data-l=\"all\"><g data-l=\"main\"><path d=\"M6 8.25L6 15.75\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"req\"><path d=\"M18 15.75V9A3 3 0 0 0 15 6H13\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"n1\"><path d=\"M3.75 6A2.25 2.25 0 1 1 8.25 6A2.25 2.25 0 1 1 3.75 6Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"n2\"><path d=\"M3.75 18A2.25 2.25 0 1 1 8.25 18A2.25 2.25 0 1 1 3.75 18Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"n3\"><path d=\"M15.75 18A2.25 2.25 0 1 1 20.25 18A2.25 2.25 0 1 1 15.75 18Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "draw",
      "on": [
        "req"
      ]
    }
  },
  "Globe": {
    "glyph": "globe",
    "markup": "<g data-l=\"all\"><g data-l=\"ring\"><path d=\"M3 12A9 9 0 1 1 21 12A9 9 0 1 1 3 12Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"west\"><path d=\"M12 3A4.6 9 0 0 0 12 21\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"east\"><path d=\"M12 3A4.6 9 0 0 1 12 21\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"equator\"><path d=\"M3 12L21 12\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"back\" opacity=\"0\"><path d=\"M12 3A8.993 9 0 0 0 12 21\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "turn",
      "on": [
        "west",
        "east",
        "back"
      ],
      "at": [
        -30.74,
        30.74,
        -92.22
      ],
      "step": 61.48,
      "ms": 900,
      "o": [
        12,
        12
      ],
      "edge": [
        66,
        90
      ],
      "fill": {
        "edge": [
          38,
          54
        ]
      }
    }
  },
  "Info": {
    "glyph": "info",
    "markup": "<g data-l=\"all\"><g data-l=\"ring\"><path d=\"M3 12A9 9 0 1 1 21 12A9 9 0 1 1 3 12Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"dot\"><path d=\"M10.4 7.25A1.6 1.6 0 1 1 13.6 7.25A1.6 1.6 0 1 1 10.4 7.25Z\" fill=\"currentColor\"/></g><g data-l=\"stem\"><path d=\"M12 11.5L12 17.5\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "bounce",
      "on": [
        "dot",
        "stem"
      ],
      "by": true,
      "amp": 1.1,
      "o": [
        12,
        17.5
      ]
    }
  },
  "KeyRound": {
    "glyph": "key-round",
    "markup": "<g data-l=\"all\"><g data-l=\"bow\"><path d=\"M9.5 9A5.5 5.5 0 1 1 20.5 9A5.5 5.5 0 1 1 9.5 9Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"hole\"><path d=\"M14.15 8.25A1.6 1.6 0 1 1 17.35 8.25A1.6 1.6 0 1 1 14.15 8.25Z\" fill=\"currentColor\"/></g><g data-l=\"shaft\"><path d=\"M11.111 12.889L2.272 21.728M4.747 19.253L6.338 20.844M6.868 17.132L8.459 18.723\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": "all",
      "x": [
        -0.8,
        0
      ],
      "y": [
        0.8,
        0
      ],
      "ms": 360
    }
  },
  "Laptop": {
    "glyph": "laptop",
    "markup": "<g data-l=\"all\"><g data-l=\"screen\"><path d=\"M5 8.6C5 7.114 5 6.172 5.586 5.586C6.172 5 7.114 5 8.6 5L15.4 5C16.886 5 17.828 5 18.414 5.586C19 6.172 19 7.114 19 8.6L19 11.4C19 12.886 19 13.828 18.414 14.414C17.828 15 16.886 15 15.4 15L8.6 15C7.114 15 6.172 15 5.586 14.414C5 13.828 5 12.886 5 11.4Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"base\"><path d=\"M3 19L21 19\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": [
        "screen"
      ],
      "o": [
        12,
        16
      ],
      "gy": [
        0.12
      ],
      "ms": 340
    }
  },
  "LayoutPanelLeft": {
    "glyph": "layout-panel-left",
    "markup": "<g data-l=\"all\"><g data-l=\"t0\"><path d=\"M4 5.8C4 5.057 4 4.586 4.293 4.293C4.586 4 5.057 4 5.8 4L8.2 4C8.943 4 9.414 4 9.707 4.293C10 4.586 10 5.057 10 5.8L10 18.2C10 18.943 10 19.414 9.707 19.707C9.414 20 8.943 20 8.2 20L5.8 20C5.057 20 4.586 20 4.293 19.707C4 19.414 4 18.943 4 18.2Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"t1\"><path d=\"M14 5.8C14 5.057 14 4.586 14.293 4.293C14.586 4 15.057 4 15.8 4L18.2 4C18.943 4 19.414 4 19.707 4.293C20 4.586 20 5.057 20 5.8L20 8.2C20 8.943 20 9.414 19.707 9.707C19.414 10 18.943 10 18.2 10L15.8 10C15.057 10 14.586 10 14.293 9.707C14 9.414 14 8.943 14 8.2Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"t2\"><path d=\"M14 15.8C14 15.057 14 14.586 14.293 14.293C14.586 14 15.057 14 15.8 14L18.2 14C18.943 14 19.414 14 19.707 14.293C20 14.586 20 15.057 20 15.8L20 18.2C20 18.943 20 19.414 19.707 19.707C19.414 20 18.943 20 18.2 20L15.8 20C15.057 20 14.586 20 14.293 19.707C14 19.414 14 18.943 14 18.2Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": [
        [
          "t0"
        ],
        [
          "t1"
        ],
        [
          "t2"
        ]
      ],
      "by": true,
      "stagger": 70,
      "o": [
        12,
        12
      ],
      "s": [
        0.86,
        1.03
      ]
    }
  },
  "Lock": {
    "glyph": "lock",
    "markup": "<g data-l=\"all\"><g data-l=\"shackle\"><path d=\"M8 11V7A4 4 0 0 1 16 7V11\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"body\"><path d=\"M5 16C5 14.171 5 12.757 5.879 11.879C6.757 11 8.171 11 10 11L14 11C15.829 11 17.243 11 18.121 11.879C19 12.757 19 14.171 19 16L19 16C19 17.829 19 19.243 18.121 20.121C17.243 21 15.829 21 14 21L10 21C8.171 21 6.757 21 5.879 20.121C5 19.243 5 17.829 5 16Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"hole\"><path d=\"M12 14.9L12 17.175\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": [
        "shackle"
      ],
      "y": [
        -1.8,
        0.45
      ],
      "ms": 260
    }
  },
  "Menu": {
    "glyph": "menu",
    "markup": "<g data-l=\"all\"><g data-l=\"l0\"><path d=\"M4 5L20 5\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"l1\"><path d=\"M4 12L20 12\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"l2\"><path d=\"M4 19L20 19\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": [
      {
        "t": "keys",
        "on": [
          "l0"
        ],
        "y": [
          -1.2,
          0.2
        ]
      },
      {
        "t": "keys",
        "on": [
          "l2"
        ],
        "y": [
          1.2,
          -0.2
        ]
      }
    ]
  },
  "MessagesSquare": {
    "glyph": "messages-square",
    "markup": "<defs><mask id=\"ICON_ID-m0\" maskUnits=\"userSpaceOnUse\" x=\"-6\" y=\"-6\" width=\"36\" height=\"36\"><rect x=\"-6\" y=\"-6\" width=\"36\" height=\"36\" fill=\"#fff\"/><g data-l=\"front\"><path d=\"M9 14.05C9 12.378 9 11.318 9.659 10.659C10.318 10 11.378 10 13.05 10L16.95 10C18.622 10 19.682 10 20.341 10.659C21 11.318 21 12.378 21 14.05L21 21L13.05 21C11.378 21 10.318 21 9.659 20.341C9 19.682 9 18.622 9 16.95Z\" fill=\"#000\" stroke=\"#000\" stroke-width=\"5.5\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></mask></defs><g data-l=\"all\"><g mask=\"url(#ICON_ID-m0)\"><g data-l=\"back\"><path d=\"M3 7.05C3 5.378 3 4.318 3.659 3.659C4.318 3 5.378 3 7.05 3L10.95 3C12.622 3 13.682 3 14.341 3.659C15 4.318 15 5.378 15 7.05L15 9.95C15 11.622 15 12.682 14.341 13.341C13.682 14 12.622 14 10.95 14L3 14Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g><g data-l=\"front\"><path d=\"M9 14.05C9 12.378 9 11.318 9.659 10.659C10.318 10 11.378 10 13.05 10L16.95 10C18.622 10 19.682 10 20.341 10.659C21 11.318 21 12.378 21 14.05L21 21L13.05 21C11.378 21 10.318 21 9.659 20.341C9 19.682 9 18.622 9 16.95Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": [
        [
          "back"
        ],
        [
          "front"
        ]
      ],
      "by": true,
      "stagger": 140,
      "s": [
        1.08,
        1
      ],
      "ms": 220
    }
  },
  "Monitor": {
    "glyph": "monitor",
    "markup": "<g data-l=\"all\"><g data-l=\"screen\"><path d=\"M3 7.6C3 6.114 3 5.172 3.586 4.586C4.172 4 5.114 4 6.6 4L17.4 4C18.886 4 19.828 4 20.414 4.586C21 5.172 21 6.114 21 7.6L21 11.4C21 12.886 21 13.828 20.414 14.414C19.828 15 18.886 15 17.4 15L6.6 15C5.114 15 4.172 15 3.586 14.414C3 13.828 3 12.886 3 11.4Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"stand\"><path d=\"M12 15L12 20M8 20L16 20\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "wiggle",
      "on": [
        "screen"
      ],
      "o": [
        12,
        16
      ],
      "deg": 6,
      "hz": 2.2
    }
  },
  "Moon": {
    "glyph": "moon",
    "markup": "<g data-l=\"all\"><g data-l=\"moon\"><path d=\"M11.56 2.272A9.05 9.05 0 1 0 21.678 12.39A8 8 0 0 1 11.56 2.272Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "wiggle",
      "on": "all",
      "o": [
        12,
        12
      ],
      "deg": 12,
      "hz": 2.2
    }
  },
  "Pause": {
    "glyph": "pause",
    "markup": "<g data-l=\"all\"><g data-l=\"p1\"><path d=\"M5 6C5 5.585 5 4.879 5.439 4.439C5.879 4 6.585 4 7 4L7 4C7.415 4 8.121 4 8.561 4.439C9 4.879 9 5.585 9 6L9 18C9 18.415 9 19.121 8.561 19.561C8.121 20 7.415 20 7 20L7 20C6.585 20 5.879 20 5.439 19.561C5 19.121 5 18.415 5 18Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"p2\"><path d=\"M15 6C15 5.585 15 4.879 15.439 4.439C15.879 4 16.585 4 17 4L17 4C17.415 4 18.121 4 18.561 4.439C19 4.879 19 5.585 19 6L19 18C19 18.415 19 19.121 18.561 19.561C18.121 20 17.415 20 17 20L17 20C16.585 20 15.879 20 15.439 19.561C15 19.121 15 18.415 15 18Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": [
        "p1",
        "p2"
      ],
      "by": true,
      "sy": [
        0.8
      ],
      "o": [
        12,
        12
      ],
      "ms": 420
    }
  },
  "Play": {
    "glyph": "play",
    "markup": "<g data-l=\"all\"><g data-l=\"tri\"><path d=\"M6 10.453C6 7.129 6 5.407 7.28 4.692C8.561 3.976 10.027 4.878 12.858 6.621L15.372 8.168C17.943 9.749 19.33 10.603 19.33 12C19.33 13.397 17.943 14.251 15.372 15.832L12.858 17.379C10.027 19.122 8.561 20.024 7.28 19.308C6 18.593 6 16.871 6 13.547Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": "all",
      "x": [
        1.2
      ],
      "ms": 420
    }
  },
  "RadioTower": {
    "glyph": "radio-tower",
    "markup": "<g data-l=\"all\"><g data-l=\"tower\"><path d=\"M8 21L12 8L16 21M9.231 17L14.769 17\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"dot\" data-vc=\"0\"><path d=\"M10.24 8A1.76 1.76 0 1 1 13.76 8A1.76 1.76 0 1 1 10.24 8Z\" fill=\"currentColor\"/></g><g data-l=\"w1\" data-vc=\"1\"><path d=\"M7.771 9.539A4.5 4.5 0 0 1 7.771 6.461M16.229 6.461A4.5 4.5 0 0 1 16.229 9.539\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"w2\" data-vc=\"2\"><path d=\"M4.628 13.162A9 9 0 0 1 4.628 2.838M19.372 2.838A9 9 0 0 1 19.372 13.162\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "variable",
      "on": [
        "dot",
        "w1",
        "w2"
      ],
      "mode": "cumulative"
    }
  },
  "RotateCcw": {
    "glyph": "rotate-ccw",
    "markup": "<g data-l=\"all\"><g data-l=\"arc\"><path d=\"M4.529 13.05A7.75 7.75 0 1 0 7.805 6.027\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"head\"><path d=\"M11.111 7.175L7.805 6.027L8.953 2.72\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "rotate",
      "on": "all",
      "deg": -360,
      "dip": 0.07
    }
  },
  "ShieldCheck": {
    "glyph": "shield-check",
    "markup": "<g data-l=\"all\"><g data-l=\"shield\"><path d=\"M5 6A3 3 0 0 1 8 3H16A3 3 0 0 1 19 6V11.5A9.946 9.946 0 0 1 12 21A9.946 9.946 0 0 1 5 11.5Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"check\"><path d=\"M8.75 11.5L11 13.75L15.25 9.5\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "draw",
      "on": [
        "check"
      ]
    }
  },
  "Star": {
    "glyph": "star",
    "markup": "<g data-l=\"all\"><g data-l=\"star\"><path d=\"M10.224 4.988C10.957 3.503 11.316 2.776 12 2.776C12.684 2.776 13.043 3.503 13.776 4.988L14.815 7.093C14.97 7.409 15.08 7.632 15.26 7.763C15.44 7.893 15.687 7.929 16.034 7.98L18.358 8.317C19.997 8.555 20.799 8.672 21.01 9.322C21.222 9.973 20.641 10.539 19.455 11.695L17.774 13.333C17.522 13.579 17.344 13.753 17.275 13.964C17.207 14.175 17.249 14.421 17.308 14.767L17.705 17.081C17.985 18.714 18.122 19.513 17.569 19.915C17.016 20.317 16.298 19.939 14.832 19.169L12.754 18.076C12.443 17.913 12.222 17.797 12 17.797C11.778 17.797 11.557 17.913 11.246 18.076L9.168 19.169C7.702 19.939 6.984 20.317 6.431 19.915C5.878 19.513 6.015 18.714 6.295 17.081L6.692 14.767C6.751 14.421 6.793 14.175 6.725 13.964C6.656 13.753 6.478 13.579 6.226 13.333L4.545 11.695C3.359 10.539 2.778 9.973 2.99 9.322C3.201 8.672 4.003 8.555 5.642 8.317L7.966 7.98C8.313 7.929 8.56 7.893 8.74 7.763C8.92 7.632 9.03 7.409 9.185 7.093Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": [
      {
        "t": "rotate",
        "on": "all",
        "deg": 72,
        "o": [
          12,
          12.25
        ]
      },
      {
        "t": "keys",
        "on": "all",
        "o": [
          12,
          12.25
        ],
        "s": [
          0.84,
          1.08
        ]
      }
    ]
  },
  "Sun": {
    "glyph": "sun",
    "markup": "<g data-l=\"all\"><g data-l=\"core\"><path d=\"M8.25 12A3.75 3.75 0 1 1 15.75 12A3.75 3.75 0 1 1 8.25 12Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"rays\"><path d=\"M20.3 12L21 12M17.869 17.869L18.364 18.364M12 20.3L12 21M6.131 17.869L5.636 18.364M3.7 12L3 12M6.131 6.131L5.636 5.636M12 3.7L12 3M17.869 6.131L18.364 5.636\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": [
      {
        "t": "rotate",
        "on": [
          "rays"
        ],
        "deg": 45
      },
      {
        "t": "keys",
        "on": [
          "core"
        ],
        "o": [
          12,
          12
        ],
        "s": [
          0.86,
          1
        ]
      }
    ]
  },
  "Terminal": {
    "glyph": "terminal",
    "markup": "<g data-l=\"all\"><g data-l=\"window\"><path d=\"M3 10.4C3 8.171 3 6.757 3.879 5.879C4.757 5 6.171 5 8.4 5L15.6 5C17.829 5 19.243 5 20.121 5.879C21 6.757 21 8.171 21 10.4L21 13.6C21 15.829 21 17.243 20.121 18.121C19.243 19 17.829 19 15.6 19L8.4 19C6.171 19 4.757 19 3.879 18.121C3 17.243 3 15.829 3 13.6Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"prompt\"><path d=\"M7 9L10 12L7 15\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"cursor\"><path d=\"M12.5 15L16.5 15\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": [
        "cursor"
      ],
      "a": [
        0,
        1,
        0,
        1
      ],
      "ms": 720
    }
  },
  "X": {
    "glyph": "x",
    "markup": "<g data-l=\"all\"><g data-l=\"x\"><path d=\"M6 6L18 18M18 6L6 18\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "rotate",
      "on": [
        "x"
      ],
      "deg": 90,
      "o": [
        12,
        12
      ]
    }
  },
  "ZoomIn": {
    "glyph": "zoom-in",
    "markup": "<g data-l=\"all\"><g data-l=\"lens\"><path d=\"M4 10A6 6 0 1 1 16 10A6 6 0 1 1 4 10Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"handle\"><path d=\"M14.243 14.243L20 20\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"plus\"><path d=\"M10 7.5L10 12.5M7.5 10L12.5 10\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": [
        "lens",
        "plus"
      ],
      "o": [
        10,
        10
      ],
      "s": [
        1.12,
        0.98
      ]
    }
  },
  "ZoomOut": {
    "glyph": "zoom-out",
    "markup": "<g data-l=\"all\"><g data-l=\"lens\"><path d=\"M4 10A6 6 0 1 1 16 10A6 6 0 1 1 4 10Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"handle\"><path d=\"M14.243 14.243L20 20\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g><g data-l=\"minus\"><path d=\"M7.5 10L12.5 10\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" pathLength=\"1\"/></g></g>",
    "effect": {
      "t": "keys",
      "on": [
        "lens",
        "minus"
      ],
      "o": [
        10,
        10
      ],
      "s": [
        0.86,
        1.02
      ]
    }
  }
};
