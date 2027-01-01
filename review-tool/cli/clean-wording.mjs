// Wording clean-ups agreed with the client (1 Jan 2027), applied to the script text when a set is prepared:
//   1. No city after a school name:  "Somerville School Noida with 93%" → "Somerville School with 93%"
//   2. The student's name is said once, in the greeting:  "Welcome aboard, Asha!" → "Welcome aboard!"
//   3. Percentages are said rounded:  "95.5%" → "over 95%". CGPAs keep their decimal.
// A city that is part of the name stays ("Delhi Public School", "Lucknow Public School"), and so does one after a
// college or university, where it says which one it is ("NIT Durgapur", "IIT Indore", "St. Xavier's College, Kolkata").

const CITIES = `New Delhi|Delhi|Greater Noida|Noida|Gurgaon|Gurugram|Ghaziabad|Faridabad|Indirapuram|Dwarka|Narela|Rohini|Pitampura
|Vasant Kunj|Vasant Vihar|Saket|Navi Mumbai|Mumbai|Thane|Pune|Nagpur|Nashik|Aurangabad|Kolhapur|Bangalore|Bengaluru|Mysore|Mysuru
|Mangalore|Mangaluru|Hubli|Chennai|Coimbatore|Madurai|Anupuram|Trichy|Salem|Vellore|Hyderabad|Secunderabad|Warangal|Visakhapatnam|Vizag
|Vijayawada|Guntur|Tirupati|Kolkata|Howrah|Siliguri|Durgapur|Newtown|Ruby Park|Asansol|Jaipur|Kota|Udaipur|Jodhpur|Ajmer|Bikaner|Sikar|Alwar|Bhilwara
|Lucknow|Kanpur|Agra|Varanasi|Prayagraj|Allahabad|Meerut|Bareilly|Aligarh|Moradabad|Gorakhpur|Jhansi|Mathura|Saharanpur|Dehradun
|Haridwar|Roorkee|Haldwani|Nainital|Mussoorie|Chandigarh|Mohali|Panchkula|Ludhiana|Amritsar|Jalandhar|Patiala|Bathinda|Ambala|Karnal
|Panipat|Sonipat|Rohtak|Hisar|Kurukshetra|Rewari|Shimla|Sanawar|Jammu|Srinagar|Ahmedabad|Surat|Vadodara|Baroda|Rajkot|Gandhinagar|Vapi|Bhopal
|Indore|Gwalior|Jabalpur|Ujjain|Raipur|Bhilai|Bilaspur|Patna|Gaya|Muzaffarpur|Bhagalpur|Ranchi|Jamshedpur|Dhanbad|Bokaro|Bhubaneswar
|Cuttack|Rourkela|Guwahati|Shillong|Kochi|Cochin|Trivandrum|Thiruvananthapuram|Calicut|Kozhikode|Goa|Kathmandu|Dubai|Sharjah|Abu Dhabi
|Doha|Muscat|Kuwait|Riyadh|Singapore|Lagos`.replace(/\n/g, "");
const COUNTRIES = "Qatar|UAE|Oman|Nepal|India|Nigeria";
// Daly and Mayo are schools despite the name.
const SCHOOL = "School|Vidyalaya|Vidyalay|Vidya Mandir|Vidyapeeth|Academy|Convent|DPS|DAV|Daly College|Mayo College";
// Not when the city starts a longer name ("… School, Delhi University").
const NOT_A_NAME = "(?!\\s+(?:University|Public|College|School|Institute|International))";
const CITY = new RegExp(`(?<=\\b(?:${SCHOOL})),?\\s+(?:in\\s+)?(?:${CITIES})(?:,?\\s+(?:${COUNTRIES}))?(?![\\p{L}\\p{N}])${NOT_A_NAME}`, "gu");

const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** First name as used in the greeting: "Hey Asha, congratulations…" → "Asha". */
export const greetingName = text => text.match(/^\W*(?:Hey|Hi|Hello|Dear),?\s+([\p{L}\p{M}'’-]+)/u)?.[1] ?? null;

/** One sentence → the sentence as it should be said. `name` = the student's first name (null = skip that rule). */
export function cleanWording(sentence, name) {
    let out = sentence.replace(CITY, "")
        .replace(/(?<![\d.])(?:(?:over|above|more than)\s+)?(\d{1,2})\.\d*[1-9]\d*\s?%/gi, "over $1%");
    if (name) out = out.replace(new RegExp(`^(\\W*Welcome\\b[^.!?]*?),\\s+${escapeRegex(name)}(?=\\s*(?:[,.!?…—–]|$))`, "u"), "$1");
    return out;
}
