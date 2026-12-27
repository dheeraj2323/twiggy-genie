// Presentation only. Keep the actual catalogue, tool arguments, IDs and transcript unchanged.
const words: Record<string, string> = {
  Aloo:"आलू", Bhaji:"भाजी", Bhature:"भटूरे", Bhel:"भेल", Biryani:"बिरयानी", Bowl:"बाउल",
  Brownie:"ब्राउनी", Butter:"बटर", Chaat:"चाट", Chettinad:"चेट्टिनाड", Chicken:"चिकन",
  Chikki:"चिक्की", Chilli:"चिली", Chocolate:"चॉकलेट", Chole:"छोले", Coastal:"कोस्टल",
  Combo:"कॉम्बो", Crab:"क्रैब", Curry:"करी", Custard:"कस्टर्ड", Dabeli:"दाबेली", Dal:"दाल",
  Dosa:"डोसा", Dum:"दम", Egg:"एग", Fish:"फिश", Fried:"फ्राइड", Fruit:"फ्रूट", Fry:"फ्राई",
  Grilled:"ग्रिल्ड", Gulab:"गुलाब", Hakka:"हक्का", Hyderabadi:"हैदराबादी", Idli:"इडली",
  Jamun:"जामुन", Jeera:"जीरा", Josh:"जोश", Kadai:"कड़ाही", Kathi:"काठी", Khichdi:"खिचड़ी",
  Kung:"कुंग", Large:"बड़ा", Lemon:"लेमन", Makhani:"मखनी", Manchurian:"मंचूरियन",
  Masala:"मसाला", Medu:"मेदु", Millet:"मिलेट", Mutton:"मटन", Mysore:"मैसूर",
  Noodles:"नूडल्स", Paneer:"पनीर", Pani:"पानी", Pao:"पाओ", Paratha:"पराठा", Pav:"पाव",
  Peanut:"मूँगफली", Prawn:"प्रॉन", Puri:"पूरी", Quinoa:"किनोआ", Rasmalai:"रसमलाई",
  Rava:"रवा", Regular:"सामान्य", Rice:"राइस", Rogan:"रोगन", Roll:"रोल", Salad:"सलाद",
  Sambar:"सांभर", Schezwan:"शेज़वान", Special:"ख़ास", Sprouts:"स्प्राउट्स", Thali:"थाली",
  Tikka:"टिक्का", Upma:"उपमा", Vada:"वड़ा", Veg:"वेज",
  Cafe:"कैफ़े", Co:"को", Corner:"कॉर्नर", Darbar:"दरबार", Desi:"देसी", Dragon:"ड्रैगन",
  Express:"एक्सप्रेस", Green:"ग्रीन", Grill:"ग्रिल", House:"हाउस", Hub:"हब", Junction:"जंक्शन",
  Kitchen:"किचन", Point:"पॉइंट", Royal:"रॉयल", Spice:"स्पाइस", Sweet:"स्वीट", Tadka:"तड़का",
  Tiffin:"टिफ़िन", Urban:"अर्बन", Bengaluru:"बेंगलुरु", Delhi:"दिल्ली", Chennai:"चेन्नई",
  Hyderabad:"हैदराबाद", Mumbai:"मुंबई", Pune:"पुणे", North:"उत्तर", South:"दक्षिण",
  Indian:"भारतीय", Chinese:"चीनी", Street:"स्ट्रीट", Food:"फ़ूड", Seafood:"समुद्री व्यंजन",
  Healthy:"पौष्टिक", Desserts:"मिठाइयाँ",
};

export function hindiName(name: string): string {
  return name.replace(/\bLemon Rice\b/g, "नींबू चावल").replace(/\bJeera Rice\b/g, "जीरा चावल")
    .replace(/[A-Za-z]+/g, word => Object.hasOwn(words, word) ? words[word] : word);
}

export function hindiItems(items: { name: string; quantity: number }[]): string {
  return items.map(item => item.quantity + " × " + hindiName(item.name)).join(", ");
}

export const hindiReview = "कृपया स्क्रीन पर पूरा विवरण देखकर ही ऑर्डर की पुष्टि करें।";
export const hindiRetry = "अभी जवाब नहीं मिल पाया। कृपया थोड़ी देर बाद फिर कोशिश करें।";
export const hindiUncertain = "अनुरोध पूरा हुआ या नहीं, इसकी पुष्टि नहीं हो सकी। दोबारा कोशिश करने से पहले अपनी टोकरी और ऑर्डर ज़रूर देख लें।";
export const hindiLarge = "यह राशि ₹2,000 से ज़्यादा है। अभी ऑर्डर नहीं दिया गया है।";
// Hands-free checkout intentionally only accepts the original spoken English word “yes”.
export const hindiConfirm = (large: boolean) => large
  ? hindiLarge + " ऑर्डर देने के लिए एक बार और ‘येस’ कहें या स्क्रीन पर पुष्टि करें।"
  : "ऑर्डर देने के लिए ‘येस’ कहें या स्क्रीन पर पुष्टि करें। कोई बदलाव चाहिए तो बताइए।";

// Unknown or incomplete warnings must require full on-screen review.
export function hindiWarning(issue: {code: string; message: string}): string | null {
  if (issue.code === "OVER_PROFILE_BUDGET") {
    const amounts = issue.message.match(/^Total (₹[\d,]+) is over the usual budget of (₹[\d,]+)$/);
    if (amounts) return "कुल राशि " + amounts[1] + " आपके सामान्य बजट " + amounts[2] + " से ज़्यादा है।";
  }
  if (issue.code === "OUTSIDE_OPENING_HOURS") {
    const hours = issue.message.match(/^(.+) is outside its opening hours \(([^)]+) IST\)$/);
    if (hours) return hindiName(hours[1]) + " अभी बंद है। खुलने का समय " + hours[2] + " है।";
  }
  return null;
}
