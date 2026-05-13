const mongoose = require('mongoose');
const dotenv = require('dotenv');

dotenv.config({ path: './.env' });

const DB = process.env.DATABASE || process.env.MONGO_URI;

mongoose.connect(DB).then(() => {
    console.log('🔥 Database Connected!');
    deleteData();
}).catch(err => {
    console.log('❌ DB Connection Error:', err);
});

const deleteData = async () => {
    try {
        // সরাসরি কালেকশন এক্সেস করা হচ্ছে
        const collectionName = 'banks'; // আপনার ডাটাবেসে কালেকশনের নাম যদি 'banks' হয়
        
        const count = await mongoose.connection.db.collection(collectionName).countDocuments();
        console.log(`⏳ Deleting ${count} documents from "${collectionName}"...`);

        await mongoose.connection.db.collection(collectionName).deleteMany({});
        console.log(`✅ All data deleted from "${collectionName}" successfully!`);
        
    } catch (error) {
        console.log('❌ Error:', error.message);
    }
    process.exit();
};
