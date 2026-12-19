/** Decorative account cards for the initial, empty pool. */
export function AccountArt() {
  return (
    <svg aria-hidden="true" viewBox="0 0 320 172" className="w-72 max-w-full">
      <defs>
        <pattern id="pool-dots" width="12" height="12" patternUnits="userSpaceOnUse">
          <circle cx="6" cy="6" r=".95" fill="#94b9b4" />
        </pattern>
        <radialGradient id="pool-fade">
          <stop offset=".35" stopColor="white" />
          <stop offset="1" stopColor="white" stopOpacity="0" />
        </radialGradient>
        <mask id="pool-field"><ellipse cx="160" cy="91" rx="160" ry="86" fill="url(#pool-fade)" /></mask>
        <filter id="pool-shadow" x="-35%" y="-35%" width="170%" height="185%">
          <feDropShadow dx="0" dy="5" stdDeviation="4" floodColor="#193c42" floodOpacity=".1" />
        </filter>
      </defs>
      <rect width="320" height="172" fill="url(#pool-dots)" mask="url(#pool-field)" />
      {[-1, 1].map(side => (
        <g key={side} transform={`translate(${160 + side * 60} 98) rotate(${side * 15})`}>
          <rect x="-39" y="-43" width="78" height="86" rx="11" fill="#f6fafa" stroke="#c4d8d6" />
          <circle cy="-13" r="15" fill="#dfebea" />
          <circle cy="-16" r="5" fill="#9dbbb9" />
          <path d="M-9 -5a9 7 0 0 1 18 0" fill="#9dbbb9" />
          <path d="M-20 14H20M-12 24H12" stroke="#c9dbda" strokeWidth="4" strokeLinecap="round" />
        </g>
      ))}
      <g filter="url(#pool-shadow)">
        <rect x="106" y="26" width="108" height="120" rx="15" fill="white" stroke="#b2d2ce" />
        <rect x="146" y="35" width="28" height="5" rx="2.5" fill="#dce9e7" />
        <circle cx="160" cy="77" r="27" fill="#d9f5ed" />
        <circle cx="160" cy="71" r="9" fill="#0d8877" />
        <path d="M143 94c0-16 34-16 34 0-9 8-25 8-34 0" fill="#0d8877" />
        <path d="M133 117h54" stroke="#7baaa4" strokeWidth="5" strokeLinecap="round" />
        <path d="M144 129h32" stroke="#d1e4e1" strokeWidth="4" strokeLinecap="round" />
        <circle cx="207" cy="128" r="18" fill="#087b6d" stroke="white" strokeWidth="3"/>
        <path d="M207 121v14m-7-7h14" stroke="white" strokeWidth="2.5" strokeLinecap="round"/>
      </g>
      <path d="M78 27v12m-6-6h12m177 78v10m-5-5h10" stroke="#58ac9f" strokeWidth="2" strokeLinecap="round"/>
      <path d="M235 16q1 10 10 11-9 1-10 11-1-10-10-11 9-1 10-11" fill="#ecb449"/>
    </svg>
  );
}
