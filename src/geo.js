// Bangladesh districts → divisions, with common spellings and Bangla names, for area reports.
const D = {
  Dhaka: ['Dhaka', 'Gazipur', 'Narayanganj', 'Narsingdi', 'Manikganj', 'Munshiganj', 'Tangail', 'Kishoreganj', 'Faridpur', 'Madaripur', 'Gopalganj', 'Rajbari', 'Shariatpur'],
  Chattogram: ['Chattogram', "Cox's Bazar", 'Cumilla', 'Feni', 'Brahmanbaria', 'Noakhali', 'Lakshmipur', 'Chandpur', 'Rangamati', 'Khagrachhari', 'Bandarban'],
  Rajshahi: ['Rajshahi', 'Bogura', 'Pabna', 'Sirajganj', 'Natore', 'Naogaon', 'Chapainawabganj', 'Joypurhat'],
  Khulna: ['Khulna', 'Jashore', 'Satkhira', 'Bagerhat', 'Kushtia', 'Chuadanga', 'Meherpur', 'Jhenaidah', 'Magura', 'Narail'],
  Barishal: ['Barishal', 'Patuakhali', 'Bhola', 'Pirojpur', 'Barguna', 'Jhalokati'],
  Sylhet: ['Sylhet', 'Moulvibazar', 'Habiganj', 'Sunamganj'],
  Rangpur: ['Rangpur', 'Dinajpur', 'Kurigram', 'Gaibandha', 'Nilphamari', 'Lalmonirhat', 'Thakurgaon', 'Panchagarh'],
  Mymensingh: ['Mymensingh', 'Jamalpur', 'Netrokona', 'Sherpur'],
};

// Extra spellings / Bangla / well-known Dhaka & Chattogram city areas → district
const ALIASES = {
  Chattogram: ['chittagong', 'ctg', 'চট্টগ্রাম', 'agrabad', 'halishahar', 'pahartali', 'chawkbazar ctg'],
  "Cox's Bazar": ['coxs bazar', 'cox bazar', 'coxsbazar', 'কক্সবাজার'],
  Cumilla: ['comilla', 'কুমিল্লা'],
  Jashore: ['jessore', 'যশোর'],
  Bogura: ['bogra', 'বগুড়া'],
  Barishal: ['barisal', 'বরিশাল'],
  Chapainawabganj: ['chapai nawabganj', 'chapainababganj', 'nawabganj'],
  Moulvibazar: ['moulvi bazar', 'maulvibazar', 'মৌলভীবাজার'],
  Jhalokati: ['jhalakathi', 'jhalokathi'],
  Khagrachhari: ['khagrachari'],
  Netrokona: ['netrakona', 'নেত্রকোনা'],
  Lakshmipur: ['laxmipur', 'লক্ষ্মীপুর'],
  Brahmanbaria: ['b.baria', 'bbaria', 'ব্রাহ্মণবাড়িয়া'],
  Narayanganj: ['narayangonj', 'nganj', 'নারায়ণগঞ্জ', 'নারায়ণগঞ্জ'],
  Gazipur: ['tongi', 'গাজীপুর'],
  Dhaka: ['ঢাকা', 'mirpur', 'uttara', 'gulshan', 'banani', 'dhanmondi', 'mohammadpur', 'motijheel', 'badda', 'rampura', 'khilgaon', 'jatrabari', 'bashundhara',
    'tejgaon', 'farmgate', 'mohakhali', 'malibagh', 'shantinagar', 'lalbagh', 'keraniganj', 'savar', 'baridhara', 'shyamoli', 'lalmatia', 'wari', 'demra', 'pallabi', 'kafrul', 'cantonment', 'basabo', 'banasree'],
  Sylhet: ['সিলেট', 'zindabazar', 'ambarkhana'],
  Khulna: ['খুলনা'], Rajshahi: ['রাজশাহী'], Rangpur: ['রংপুর'], Mymensingh: ['ময়মনসিংহ', 'ময়মনসিংহ'],
  Faridpur: ['ফরিদপুর'], Tangail: ['টাঙ্গাইল'], Narsingdi: ['নরসিংদী'], Feni: ['ফেনী'], Noakhali: ['নোয়াখালী'], Chandpur: ['চাঁদপুর'],
  Kushtia: ['কুষ্টিয়া'], Pabna: ['পাবনা'], Dinajpur: ['দিনাজপুর'], Habiganj: ['হবিগঞ্জ'], Sunamganj: ['সুনামগঞ্জ'], Bhola: ['ভোলা'], Jamalpur: ['জামালপুর'],
};

export const DIVISIONS = Object.keys(D);
const DIST_TO_DIV = {};
const PATTERNS = [];
for (const [div, list] of Object.entries(D)) {
  for (const d of list) {
    DIST_TO_DIV[d] = div;
    PATTERNS.push([d.toLowerCase(), d]);
  }
}
for (const [d, list] of Object.entries(ALIASES)) for (const a of list) PATTERNS.push([a.toLowerCase(), d]);
PATTERNS.sort((a, b) => b[0].length - a[0].length); // longest first

/** Best-effort district for a free-text address; prefers the match nearest the end ("…, Mirpur, Dhaka"). */
export function detectDistrict(address) {
  const a = ` ${String(address || '').toLowerCase().replace(/[.,:;/()\-]+/g, ' ')} `;
  let best = null;
  for (const [p, d] of PATTERNS) {
    const isAscii = /^[\x00-\x7F]+$/.test(p);
    const idx = isAscii ? a.lastIndexOf(` ${p.replace(/[.,]/g, ' ').trim()} `) : a.lastIndexOf(p);
    if (idx >= 0 && (!best || idx > best.idx || (idx === best.idx && p.length > best.len))) best = { idx, d, len: p.length };
  }
  return best ? best.d : null;
}

export const divisionOf = (district) => DIST_TO_DIV[district] || null;
