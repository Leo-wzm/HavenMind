export function Mark() {
  return (
    <div className="brand">
      <svg width="34" height="34" viewBox="0 0 36 36" fill="none" aria-hidden>
        <rect width="36" height="36" rx="12" fill="#175646" />
        <circle cx="20" cy="11" r="4" fill="#f8ca83" />
        <path
          d="M5 21Q14 11 23 21M9 25Q19 14 31 19M12 28Q21 20 30 23"
          stroke="#f2f4dd"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
      心屿 <small>HavenMind</small>
    </div>
  )
}
export function Landscape() {
  return (
    <svg
      className="landscape"
      aria-hidden
      viewBox="0 0 680 420"
      fill="none"
      preserveAspectRatio="xMidYMax slice"
    >
      <defs>
        <linearGradient id="lake" x2="0" y2="1">
          <stop stopColor="#bad6cb" />
          <stop offset="1" stopColor="#719e90" />
        </linearGradient>
        <linearGradient id="sun" x2="0" y2="1">
          <stop stopColor="#ffc383" />
          <stop offset="1" stopColor="#f9deb0" />
        </linearGradient>
      </defs>
      <circle cx="422" cy="131" r="73" fill="url(#sun)" />
      <path
        d="M0 137 Q88 83 166 151 T358 162 Q430 122 521 156 Q590 178 680 95 L680 320 H0"
        fill="#c5d6bf"
      />
      <path d="M0 92 Q125 149 197 188 T431 201 T680 128 V268 H0" fill="#99bcac" />
      <path d="M0 182 Q92 122 221 211 T458 217 T680 154 V303 H0" fill="#719e89" />
      <path d="M0 239 Q130 208 288 236 T680 210 V420 H0" fill="url(#lake)" />
      <path
        d="M239 269h239m-114 26h210m-323 38h188m-270 42h155m55-113h108"
        stroke="#e7e9c3"
        strokeWidth="2"
        opacity=".75"
        strokeLinecap="round"
      />
      <path d="M0 161q79 4 142 59t183 60q-192 1-325 54" fill="#467968" />
      <path d="M680 223q-112-5-156 56t-202 34q-78 4 82 23t276-8" fill="#3a7261" />
      <g fill="#255949">
        {[0, 1, 2, 3, 4, 5, 6].map((i) => (
          <path
            key={i}
            transform={`translate(${565 + i * 21} ${276 - i * 6}) scale(${0.72 + (i % 3) * 0.26})`}
            d="M0 0v-14h-20l14-27h-8l11-21h-6l10-29 11 29H6l12 21H9l15 27H3V0Z"
          />
        ))}
      </g>
      <path d="M0 276 Q150 278 237 366Q300 416 532 373L680 330V420H0" fill="#24594b" />
      <path d="M0 366Q126 312 243 406L305 420H0 M395 420Q572 396 680 336V420" fill="#164336" />
      <path
        d="M212 67q11-2 18 8 6-15 19-14m-68 27q9 1 13 6 6-9 14-9"
        stroke="#477765"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
    </svg>
  )
}
